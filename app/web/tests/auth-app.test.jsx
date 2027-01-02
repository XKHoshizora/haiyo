// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ApiError, bumpSessionEpoch, request, setUnauthenticatedHandler } from "../src/api/http.js";
import { deferred, fakeTimers, fakeTransport, settle, syncOf } from "./fixtures.js";
import { AuthRoot, useSession } from "../src/auth/AuthRoot.jsx";
import { RETURN_KEY, clearResetToken, takeReturn } from "../src/auth/router.js";
import { signInLockedText } from "../src/auth/errors.js";
import { LEGAL_CHANGES, LEGAL_VERSIONS } from "../src/legal/versions.js";
import { draftKeys, draftsOf, peekDraft, saveDraft } from "../src/data/drafts.js";
import { StoreProvider, createDataLayer, emptyState } from "../src/data/store.jsx";
import { SettingsList, SettingsMain } from "../src/pages/Settings.jsx";

// The screens here load lazily (the app's chunk, the account screens): on a busy machine that takes longer than
// Testing Library's default 1 s wait for findBy… / waitFor, which then failed for nothing. Each wait may now take 5 s
// (and a test 15 s); it still ends as soon as what it waits for is there.
configure({ asyncUtilTimeout: 5_000 });
vi.setConfig({ testTimeout: 15_000 });

const ANN = { id: "p-ann", handle: "ann", displayName: "小安", email: "ann@x.com" };
const BO = { id: "p-bo", handle: "bo", displayName: "阿波", email: "bo@x.com" };
const SIGNED_OUT = () => new ApiError(401, "unauthenticated");
const EXPIRED_NOTICE = "登录已失效，请重新登录。";

function fakeLayer() {
  const handlers = new Set();
  const accounts = new Set();
  let retired = false;
  return {
    start: vi.fn(),
    stop: vi.fn(),
    forgetUnsent: vi.fn(),
    retire: vi.fn(() => {
      retired = true;
    }),
    isRetired: () => retired,
    onSignedOut: (fn) => {
      handlers.add(fn);
      return () => handlers.delete(fn);
    },
    onAccountChanged: (fn) => {
      accounts.add(fn);
      return () => accounts.delete(fn);
    },
    closeWith4001: () => [...handlers].forEach((fn) => fn()),
    /** A sync of the layer answered for `me`, another account (someone else signed in in this browser). */
    answeredFor: (me) => [...accounts].forEach((fn) => fn(me)),
  };
}

function fakeApi(over = {}) {
  return {
    getMe: vi.fn(async () => ANN),
    signIn: vi.fn(async () => ({})),
    signOut: vi.fn(async () => ({ success: true })),
    register: vi.fn(async () => ({ ok: true })),
    requestPasswordReset: vi.fn(async () => ({ status: true })),
    resetPassword: vi.fn(async () => ({ status: true })),
    // A site that sends mail and requires the terms (`GET /api/site`), unless a test says otherwise.
    getSite: vi.fn(async () => ({ mailDelivered: true, termsRequired: true })),
    ...over,
  };
}

// The app is on screen a moment before AuthRoot's effect has registered the layer's sign-out handler (React runs passive effects
// in a task of its own, and a slow machine lets Testing Library see the DOM first): a close sent then reaches nobody. The layer
// is started in that same effect, so once `start` was called the handler is there.
const closeWith4001 = async (layer) => {
  await waitFor(() => expect(layer.start).toHaveBeenCalled());
  act(() => layer.closeWith4001());
};

const outApi = (over) => fakeApi({ getMe: vi.fn(async () => Promise.reject(SIGNED_OUT())), ...over });
const at = (path) => history.replaceState(null, "", path);
const place = () => location.pathname + location.search;

let layers;
const createLayer = () => {
  const layer = fakeLayer();
  layers.push(layer);
  return layer;
};

function mount(api, children) {
  return render(
    <AuthRoot api={api} createLayer={createLayer}>
      {children ?? ((layer, key) => <div data-testid="app" data-key={key} />)}
    </AuthRoot>,
  );
}

const typeInto = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const submit = (name) => fireEvent.click(screen.getByRole("button", { name }));

// The acceptance (src/legal/; the service records it, app/service/src/legal.ts): the two boxes and what is sent.
const ADULT_LABEL = "我已年满 18 岁";
const AGREE_LABEL = "我已阅读并同意《服务条款》和《隐私政策》";
/** Beside the agreement: that what people say to Agents goes to AI model providers (src/auth/screens.jsx `AI_DISCLOSURE`). */
const AI_LINE = "你发给 Agent 的内容，以及你在有 Agent 的群里说的话，会交给 AI 模型服务商来生成回复；交给谁、保存多久，见隐私政策。";
const ADULT_MISSING = "请确认你已年满 18 岁";
const AGREE_MISSING = "请先阅读并同意服务条款和隐私政策";
const ACCEPTANCE = { termsVersion: LEGAL_VERSIONS.terms, privacyVersion: LEGAL_VERSIONS.privacy, adult: true };
const tickAcceptance = () => {
  fireEvent.click(screen.getByRole("checkbox", { name: ADULT_LABEL }));
  fireEvent.click(screen.getByRole("checkbox", { name: AGREE_LABEL }));
};
/** The three public pages, linked from a screen: each the shared text link, opening in a new tab (a form keeps what was typed). */
function expectLegalLinks() {
  const nav = screen.getByRole("navigation", { name: "条款与联系" });
  for (const [name, href] of [["服务条款", "/terms"], ["隐私政策", "/privacy"], ["联系我们", "/contact"]]) {
    const link = within(nav).getByRole("link", { name });
    expect([name, link.getAttribute("href"), link.getAttribute("target"), link.getAttribute("rel"), link.classList.contains("text-link")]).toEqual([name, href, "_blank", "noopener", true]);
  }
}
const me = { id: "me", kind: "person", name: "你", handle: "@ann", cell: [0, 0] };

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
});
beforeEach(() => {
  layers = [];
  at("/");
});
afterEach(() => {
  cleanup();
  clearResetToken();
  setUnauthenticatedHandler(null);
  vi.unstubAllGlobals();
});

describe("start-up", () => {
  it("shows neither screen while GET /api/me is pending, then the app for a signed-in user (me asked once)", async () => {
    let answer;
    const api = fakeApi({ getMe: vi.fn(() => new Promise((resolve) => (answer = resolve))) });
    mount(api);
    expect(screen.getByRole("status").textContent).toBe("正在加载…");
    expect(screen.queryByTestId("app")).toBeNull();
    expect(screen.queryByRole("button", { name: "登录" })).toBeNull();
    await act(async () => answer(ANN));
    expect(screen.getByTestId("app")).toBeTruthy();
    expect(api.getMe).toHaveBeenCalledTimes(1);
    expect(layers[0].start).toHaveBeenCalledTimes(1);
  });

  it("a signed-out visitor of the app lands on /signin, never seeing the app", async () => {
    mount(outApi());
    await screen.findByRole("button", { name: "登录" });
    expect(place()).toBe("/signin");
    expect(screen.queryByTestId("app")).toBeNull();
    expect(layers[0].start).not.toHaveBeenCalled();
    expect(screen.queryByText(EXPIRED_NOTICE)).toBeNull();
  });

  it("a signed-in user on /signin is sent to the app", async () => {
    at("/signin");
    mount(fakeApi());
    await screen.findByTestId("app");
    expect(place()).toBe("/");
  });

  it("when the service cannot be reached it says so and retries on request", async () => {
    const getMe = vi.fn().mockRejectedValueOnce(new ApiError(0, "network_error")).mockResolvedValue(ANN);
    mount(fakeApi({ getMe }));
    await screen.findByText("连不上服务，请检查网络后重试。");
    submit("重试");
    await screen.findByTestId("app");
    expect(getMe).toHaveBeenCalledTimes(2);
  });
});

describe("sign-in", () => {
  const signInApi = (over) => fakeApi({ getMe: vi.fn().mockRejectedValueOnce(SIGNED_OUT()).mockResolvedValue(ANN), ...over });
  async function signedOutAt(api) {
    at("/signin");
    mount(api);
    await screen.findByRole("button", { name: "登录" });
  }

  it("names the product Haiyo in the heading and on the mark", async () => {
    await signedOutAt(signInApi());
    expect(screen.getByRole("heading", { name: "登录 Haiyo" })).toBeTruthy();
    expect(screen.getByAltText("Haiyo")).toBeTruthy();
    expect(document.body.textContent).not.toContain("Agent Family");
  });

  it("its secondary links are the shared text link, not a raw anchor", async () => {
    await signedOutAt(signInApi());
    for (const name of ["忘记密码", "注册新账号"]) {
      const link = screen.getByRole("link", { name });
      expect([name, link.classList.contains("text-link"), link.classList.contains("btn")]).toEqual([name, true, false]);
    }
  });

  it("links the terms, the privacy policy and the contact page", async () => {
    await signedOutAt(signInApi());
    expectLegalLinks();
  });

  it("sets the right autocomplete attributes", async () => {
    await signedOutAt(signInApi());
    expect(screen.getByLabelText("邮箱").getAttribute("autocomplete")).toBe("email");
    expect(screen.getByLabelText("密码").getAttribute("autocomplete")).toBe("current-password");
  });

  it("invalid fields show inline errors and the first one is focused, with no request", async () => {
    const api = signInApi();
    await signedOutAt(api);
    submit("登录");
    await screen.findByText("请输入邮箱");
    expect(screen.getByText("请输入密码")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("邮箱")));
    expect(api.signIn).not.toHaveBeenCalled();
  });

  it("signs in, confirms the session with /api/me, starts the data layer and goes to the app", async () => {
    const api = signInApi();
    await signedOutAt(api);
    typeInto("邮箱", " ann@x.com ");
    typeInto("密码", "correct horse");
    submit("登录");
    await screen.findByTestId("app");
    expect(api.signIn).toHaveBeenCalledWith({ email: "ann@x.com", password: "correct horse", callbackURL: "/verify" });
    expect(place()).toBe("/");
    await waitFor(() => expect(layers[0].start).toHaveBeenCalledTimes(1));
  });

  it("a sign-in that takes back a request to delete the account hands the app that news, once", async () => {
    at("/signin");
    const api = outApi({ signIn: vi.fn(async () => ({ redirect: false, deletionWithdrawn: true })) });
    const said = [];
    const App = () => {
      const session = useSession();
      return <button type="button" onClick={() => said.push(session.takeNews())}>news</button>;
    };
    mount(api, () => <App />);
    await screen.findByRole("button", { name: "登录" });
    api.getMe = vi.fn(async () => ANN);
    typeInto("邮箱", "ann@x.com");
    typeInto("密码", "0123456789");
    submit("登录");
    fireEvent.click(await screen.findByText("news"));
    fireEvent.click(screen.getByText("news"));
    expect(said).toEqual(["注销已取消，账号照常使用。", null]);
  });

  it("that news is the account's that signed in: somebody else signed in in another tab, while the terms still stood here, is not given it", async () => {
    at("/signin");
    const said = [];
    const App = () => {
      const session = useSession();
      return <button type="button" onClick={() => said.push(session.takeNews())}>news</button>;
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "account_changed" }), { status: 409, headers: { "content-type": "application/json" } })));
    try {
      const api = outApi({
        signIn: vi.fn(async () => ({ redirect: false, deletionWithdrawn: true })),
        acceptTerms: (body) => request("POST", "/api/me/terms", body),
      });
      mount(api, () => <App />);
      await screen.findByRole("button", { name: "登录" });
      api.getMe = vi.fn().mockResolvedValueOnce({ ...ANN, termsAccepted: false, termsRequired: true }).mockResolvedValueOnce(BO);
      typeInto("邮箱", "ann@x.com");
      typeInto("密码", "0123456789");
      submit("登录");
      expect(await screen.findByRole("heading", { name: "请确认条款" })).toBeTruthy();
      tickAcceptance();
      submit("同意并继续");
      fireEvent.click(await screen.findByText("news"));
      expect(api.getMe).toHaveBeenCalledTimes(2);
      expect(said).toEqual([null]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a link to a page of the app, opened signed out, is that page after signing in (not the list)", async () => {
    const api = signInApi();
    at("/chat/00000000-0000-4000-8000-0000000000c1");
    mount(api);
    await screen.findByRole("button", { name: "登录" });
    expect(place()).toBe("/signin");
    typeInto("邮箱", "ann@x.com");
    typeInto("密码", "correct horse");
    submit("登录");
    await screen.findByTestId("app");
    expect(place()).toBe("/chat/00000000-0000-4000-8000-0000000000c1");
  });

  it.each([
    ["invalid_email_or_password", 401, "邮箱或密码不对，请再试一次。"],
    ["email_not_verified", 403, "请点最近收到的验证邮件里的链接。没收到？先看看垃圾邮件；还是没有，请 1 小时后再登录一次。"],
    ["rate_limited", 429, "操作太频繁了，请稍等一分钟再试。"],
    // An account an operator disabled: the sign-in itself is refused (B34 review B9), with the sentence the form shows.
    ["account_disabled", 401, "这个账号已被停用。如有疑问，请写信到 support@haiyo.org。"],
    // An account whose 14 days after asking to delete it are over: the request is final, the account no longer exists.
    ["account_deleted", 401, "这个账号已经删除，不能再登录了。"],
    ["network_error", 0, "连不上服务，请检查网络后重试。"],
  ])("%s is shown on the form", async (code, status, text) => {
    const api = signInApi({ signIn: vi.fn(async () => Promise.reject(new ApiError(status, code))) });
    await signedOutAt(api);
    typeInto("邮箱", "ann@x.com");
    typeInto("密码", "wrong");
    submit("登录");
    await screen.findByText(text);
    expect(screen.queryByTestId("app")).toBeNull();
    expect(place()).toBe("/signin");
  });

  it("an account an operator disabled: the right password signs in, the service refuses the session at once (401 account_disabled) and the form says so — whom to write to, never why", async () => {
    const api = signInApi({ getMe: vi.fn().mockRejectedValueOnce(SIGNED_OUT()).mockRejectedValue(new ApiError(401, "account_disabled")) });
    await signedOutAt(api);
    typeInto("邮箱", "ann@x.com");
    typeInto("密码", "correct horse");
    submit("登录");
    await screen.findByText("这个账号已被停用。如有疑问，请写信到 support@haiyo.org。");
    expect(api.signIn).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("app")).toBeNull();
    expect(place()).toBe("/signin");
    expect(layers.some((l) => l.start.mock.calls.length > 0)).toBe(false);
  });

  it.each([
    ["account_disabled", "这个账号已被停用。如有疑问，请写信到 support@haiyo.org。"],
    ["account_deleted", "这个账号已经删除，不能再登录了。"],
  ])("a session that ended says to sign in again; once that was tried, only what came of it is said (%s)", async (code, text) => {
    const api = fakeApi({ signIn: vi.fn(async () => Promise.reject(new ApiError(401, code))) });
    mount(api);
    await screen.findByTestId("app");
    await closeWith4001(layers[0]);
    await screen.findByText(EXPIRED_NOTICE);
    typeInto("邮箱", "ann@x.com");
    typeInto("密码", "correct horse");
    submit("登录");
    await screen.findByText(text);
    expect(screen.queryByText(EXPIRED_NOTICE)).toBeNull();
  });

  it("sign_in_locked says when to try again (on this clock) and that 忘记密码 gets in at once; the link is on the page", async () => {
    const availableAt = new Date(Date.now() + 9 * 60_000).toISOString();
    const api = signInApi({ signIn: vi.fn(async () => Promise.reject(new ApiError(429, "sign_in_locked", null, { availableAt }))) });
    await signedOutAt(api);
    typeInto("邮箱", "ann@x.com");
    typeInto("密码", "right-or-wrong");
    submit("登录");
    const text = signInLockedText(availableAt);
    expect(text).toMatch(/请在 \d\d:\d\d 以后再试；也可以点下面的「忘记密码」重设密码/);
    await screen.findByText(text);
    expect(screen.getByRole("link", { name: "忘记密码" }).getAttribute("href")).toBe("/forgot");
    expect(place()).toBe("/signin");
  });
});

describe("register", () => {
  /** Fills the form; ticks the 18+ declaration and the agreement unless `ticked` says otherwise. */
  const fill = (over = {}, ticked = true) => {
    const values = { 邀请码: "inv-1", 邮箱: "ann@x.com", 密码: "0123456789", 昵称: "小安", 账号名: "ann_1", ...over };
    for (const [label, value] of Object.entries(values)) typeInto(label, value);
    if (ticked) tickAcceptance();
  };
  async function open(api = outApi()) {
    at("/register");
    mount(api);
    await screen.findByRole("button", { name: "注册" });
    // The page asks the site (GET /api/site) in an effect after it is drawn: its answer — the terms required, so the two boxes — is waited
    // for, not taken to be in after a turn (on a busy machine the effect had not run yet).
    await screen.findByRole("checkbox", { name: ADULT_LABEL });
    return api;
  }

  it("points a registered person to sign-in once, by its link (it never depends on the address)", async () => {
    await open(outApi({ register: vi.fn(async () => Promise.reject(new ApiError(400, "invalid_invite"))) }));
    const said = () => document.body.textContent.match(/已有账号|已经注册过/g);
    expect(said()).toEqual(["已有账号"]);
    fill();
    submit("注册");
    await screen.findByText("邀请码无效、已过期或已用完，请向邀请你的人确认。");
    expect(said()).toEqual(["已有账号"]);
    expect(screen.getByRole("link", { name: "已有账号？去登录" }).getAttribute("href")).toBe("/signin");
  });

  describe("opened from an invitation's link (/register#<code>)", () => {
    const CODE = "Abcdefghij_-23456789";
    async function openLink(api = outApi(), path = `/register#${CODE}`) {
      at(path);
      mount(api);
      await screen.findByRole("checkbox", { name: ADULT_LABEL });
      return api;
    }
    const fillRest = () => {
      for (const [label, value] of Object.entries({ 邮箱: "ann@x.com", 密码: "0123456789", 昵称: "小安", 账号名: "ann_1" })) typeInto(label, value);
      tickAcceptance();
    };

    it("asks for no code: it is sent with the rest, stays after the # until then (in no request, no log), and is gone from there once taken", async () => {
      const api = await openLink();
      expect(screen.queryByLabelText("邀请码")).toBeNull();
      expect(screen.getByText("你收到了邀请，填好下面几项就能注册。")).toBeTruthy();
      fillRest();
      expect(location.hash).toBe(`#${CODE}`);
      const entries = history.length;
      submit("注册");
      await screen.findByText(/新账号请到 ann@x.com 查收验证邮件/);
      expect(api.register.mock.calls[0][0]).toMatchObject({ inviteCode: CODE, email: "ann@x.com" });
      // From here on whoever reads the code off the address bar could use it: it leaves it, in the same entry.
      expect(place()).toBe("/register");
      await waitFor(() => expect(location.hash).toBe(""));
      expect(history.length).toBe(entries);
      // An address that was wrong: the code is still the invitation's, and still not asked for.
      submit("邮箱写错了？改一下");
      expect(screen.queryByLabelText("邀请码")).toBeNull();
      typeInto("邮箱", "ann@y.com");
      typeInto("密码", "0123456789");
      submit("注册");
      await screen.findByText(/新账号请到 ann@y.com 查收验证邮件/);
      expect(api.register.mock.calls[1][0]).toMatchObject({ inviteCode: CODE, email: "ann@y.com", replaces: "ann@x.com" });
    });

    it("a reload after an address that was mistyped finds the code again; the page opened anew does not", async () => {
      await openLink();
      fillRest();
      submit("注册");
      await screen.findByText(/新账号请到 ann@x.com 查收验证邮件/);
      await waitFor(() => expect(location.hash).toBe(""));

      cleanup();
      const api = outApi();
      mount(api);
      await screen.findByRole("checkbox", { name: ADULT_LABEL });
      expect(screen.queryByLabelText("邀请码")).toBeNull();
      fillRest();
      submit("注册");
      await screen.findByText(/新账号请到 ann@x.com 查收验证邮件/);
      expect(api.register.mock.calls[0][0]).toMatchObject({ inviteCode: CODE });

      cleanup();
      await openLink(outApi(), "/register");
      expect(screen.getByLabelText("邀请码").value).toBe("");
    });

    it("a code that is refused is shown with what is wrong, everything typed kept; another invitation's link opened there is taken", async () => {
      const register = vi.fn().mockRejectedValueOnce(new ApiError(400, "invalid_invite")).mockResolvedValue({ ok: true });
      await openLink(outApi({ register }));
      fillRest();
      submit("注册");
      await screen.findByText("邀请码无效、已过期或已用完，请向邀请你的人确认。");
      expect(screen.getByLabelText("邀请码").value).toBe(CODE);
      expect(location.hash).toBe(`#${CODE}`);
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("邀请码")));
      act(() => {
        at("/register#Zyxwvutsrq9876543210");
        dispatchEvent(new PopStateEvent("popstate"));
      });
      await waitFor(() => expect(screen.queryByLabelText("邀请码")).toBeNull());
      submit("注册");
      await screen.findByText(/新账号请到 ann@x.com 查收验证邮件/);
      expect(register.mock.calls[1][0]).toMatchObject({ inviteCode: "Zyxwvutsrq9876543210", email: "ann@x.com", handle: "ann_1" });
    });

    it("where another code was typed in place of a refused one, a reload finds the one that was taken", async () => {
      await openLink(outApi({ register: vi.fn().mockRejectedValueOnce(new ApiError(400, "invalid_invite")).mockResolvedValue({ ok: true }) }));
      fillRest();
      submit("注册");
      await screen.findByText("邀请码无效、已过期或已用完，请向邀请你的人确认。");
      typeInto("邀请码", " Zyxwvutsrq9876543210 ");
      submit("注册");
      await screen.findByText(/新账号请到 ann@x.com 查收验证邮件/);
      await waitFor(() => expect(location.hash).toBe(""));

      cleanup();
      const api = outApi();
      mount(api);
      await screen.findByRole("checkbox", { name: ADULT_LABEL });
      expect(screen.queryByLabelText("邀请码")).toBeNull();
      fillRest();
      submit("注册");
      await screen.findByText(/新账号请到 ann@x.com 查收验证邮件/);
      expect(api.register.mock.calls[0][0]).toMatchObject({ inviteCode: "Zyxwvutsrq9876543210" });
    });

    it.each(["/register", "/register#", "/register#%E4%BD%A0"])("%s holds no code: the field is there", async (path) => {
      await openLink(outApi(), path);
      expect(screen.getByLabelText("邀请码").value).toBe("");
      expect(screen.getByText("需要邀请码才能注册。")).toBeTruthy();
    });
  });

  it("links the terms, the privacy policy and the contact page", async () => {
    await open();
    expectLegalLinks();
  });

  it.each([true, false])("the same registration answer covers new and returning users without promising mail", async (mailDelivered) => {
    await open(outApi({ getSite: vi.fn(async () => ({ mailDelivered, termsRequired: true })) }));
    fill();
    submit("注册");
    await screen.findByRole("link", { name: "去登录" });
    expect(document.body.textContent).not.toMatch(/已向|发送了一封|再发一封/);
    expect(screen.getByText(/新账号/)).toBeTruthy();
    expect(screen.getByText("已经注册过？直接登录就行。")).toBeTruthy();
    expect(screen.getByRole("link", { name: "忘记密码" }).getAttribute("href")).toBe("/forgot");
  });

  it("its sign-in link and the one on the check-your-mailbox page are the shared text link", async () => {
    await open();
    expect(screen.getByRole("link", { name: "已有账号？去登录" }).classList.contains("text-link")).toBe(true);
    fill();
    submit("注册");
    await screen.findByText(/新账号请到 ann@x.com 查收验证邮件/);
    expect(screen.getByRole("link", { name: "去登录" }).classList.contains("text-link")).toBe(true);
  });

  it("sets autocomplete for the new password and e-mail", async () => {
    await open();
    expect(screen.getByLabelText("密码").getAttribute("autocomplete")).toBe("new-password");
    expect(screen.getByLabelText("邮箱").getAttribute("autocomplete")).toBe("email");
  });

  it("validates every field and focuses the first invalid one", async () => {
    await open();
    fill({ 密码: "short", 账号名: "Bad Name" });
    submit("注册");
    await screen.findByText("密码至少 10 位");
    expect(screen.getByText("账号名为 3 到 24 位小写字母、数字或下划线")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("密码")));
  });

  it("sends the trimmed values and then asks to check the mailbox", async () => {
    const api = await open();
    fill({ 邀请码: " inv-1 ", 昵称: " 小安 " });
    submit("注册");
    await screen.findByText(/新账号请到 ann@x.com 查收验证邮件/);
    expect(api.register).toHaveBeenCalledWith({ inviteCode: "inv-1", email: "ann@x.com", password: "0123456789", displayName: "小安", handle: "ann_1", ...ACCEPTANCE });
  });

  it("an address that was wrong: 邮箱写错了？改一下 opens the form with everything as it was typed but the password, and the next registration names the wrong address", async () => {
    const api = await open(outApi({ register: vi.fn().mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(new ApiError(409, "handle_taken")).mockResolvedValue({ ok: true }) }));
    fill({ 邮箱: "ann@gmial.com" });
    submit("注册");
    await screen.findByText(/新账号请到 ann@gmial.com 查收验证邮件/);
    expect(api.register.mock.calls[0][0]).not.toHaveProperty("replaces");
    submit("邮箱写错了？改一下");
    const typed = () => ["邀请码", "邮箱", "密码", "昵称", "账号名"].map((label) => screen.getByLabelText(label).value);
    expect(typed()).toEqual(["inv-1", "ann@gmial.com", "", "小安", "ann_1"]);
    for (const name of [ADULT_LABEL, AGREE_LABEL]) expect(screen.getByRole("checkbox", { name }).checked).toBe(true);
    expect(document.activeElement).toBe(screen.getByLabelText("邮箱"));
    typeInto("邮箱", "ann@gmail.com");
    submit("注册");
    await screen.findByText("密码至少 10 位");
    expect(api.register).toHaveBeenCalledTimes(1);
    typeInto("密码", "0123456789");
    submit("注册");
    await screen.findByText("这个账号名已被占用，换一个试试。");
    typeInto("账号名", "ann_2");
    submit("注册");
    await screen.findByText(/新账号请到 ann@gmail.com 查收验证邮件/);
    expect(api.register).toHaveBeenCalledTimes(3);
    expect(api.register).toHaveBeenLastCalledWith({ inviteCode: "inv-1", email: "ann@gmail.com", password: "0123456789", displayName: "小安", handle: "ann_2", ...ACCEPTANCE, replaces: "ann@gmial.com" });
  });

  it("without the 18+ declaration and the agreement nothing is sent; each box says what it needs and the first is focused", async () => {
    const api = await open();
    fill({}, false);
    submit("注册");
    await screen.findByText(ADULT_MISSING);
    expect(screen.getByText(AGREE_MISSING)).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("checkbox", { name: ADULT_LABEL })));
    expect(api.register).not.toHaveBeenCalled();
    // One of the two is not enough.
    fireEvent.click(screen.getByRole("checkbox", { name: ADULT_LABEL }));
    submit("注册");
    await screen.findByText(AGREE_MISSING);
    expect(screen.queryByText(ADULT_MISSING)).toBeNull();
    expect(api.register).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox", { name: AGREE_LABEL }));
    submit("注册");
    await screen.findByText(/新账号请到 ann@x.com 查收验证邮件/);
    expect(api.register).toHaveBeenCalledTimes(1);
  });

  it("says Haiyo is for people 18 and older, and links the terms and the policy from the agreement, in a new tab", async () => {
    await open();
    expect(screen.getByText("Haiyo 只给 18 岁以上的人使用。")).toBeTruthy();
    const agree = screen.getByRole("checkbox", { name: AGREE_LABEL }).closest("label");
    for (const [name, href] of [["服务条款", "/terms"], ["隐私政策", "/privacy"]]) {
      const link = within(agree).getByRole("link", { name });
      expect([name, link.getAttribute("href"), link.getAttribute("target"), link.getAttribute("rel"), link.classList.contains("text-link")]).toEqual([name, href, "_blank", "noopener", true]);
    }
  });

  it("names the third-party AI beside the agreement, before the box is ticked (App Review 5.1.2(i): disclosed, then explicit permission)", async () => {
    await open();
    const agree = screen.getByRole("checkbox", { name: AGREE_LABEL });
    expect(screen.getByText(AI_LINE)).toBeTruthy();
    // Said as the box's own description, so a screen reader reads it with the box.
    expect(agree.getAttribute("aria-describedby")?.split(" ").map((id) => document.getElementById(id)?.textContent)).toContain(AI_LINE);
  });

  it("terms_outdated (the page is older than the documents) asks for a reload", async () => {
    await open(outApi({ register: vi.fn(async () => Promise.reject(new ApiError(409, "terms_outdated"))) }));
    fill();
    submit("注册");
    await screen.findByText("条款刚刚更新了，请刷新页面后再试。");
  });

  it.each([
    ["invalid_invite", 400, "邀请码", "邀请码无效、已过期或已用完，请向邀请你的人确认。"],
    ["handle_taken", 409, "账号名", "这个账号名已被占用，换一个试试。"],
  ])("%s lands on its own field, focused", async (code, status, label, text) => {
    await open(outApi({ register: vi.fn(async () => Promise.reject(new ApiError(status, code))) }));
    fill();
    submit("注册");
    await screen.findByText(text);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText(label)));
  });

  it("rate_limited is shown on the form", async () => {
    await open(outApi({ register: vi.fn(async () => Promise.reject(new ApiError(429, "rate_limited"))) }));
    fill();
    submit("注册");
    await screen.findByText("操作太频繁了，请稍等一分钟再试。");
  });

  it("on a site that sends no mail (GET /api/site), the page after registering says so instead of a mail sent", async () => {
    const api = await open(outApi({ getSite: vi.fn(async () => ({ mailDelivered: false, termsRequired: true })) }));
    fill();
    submit("注册");
    await screen.findByText("这个站点不发送邮件。新账号请向管理员索取验证链接。");
    expect(document.body.textContent).not.toMatch(/发送了一封|查收|垃圾邮件|重置链接/);
    expect(screen.getByRole("link", { name: "去登录" }).classList.contains("text-link")).toBe(true);
    expect(api.getSite).toHaveBeenCalledTimes(1);
  });

  it("a site that delivers mail directs new accounts to the mailbox", async () => {
    await open(outApi({ getSite: vi.fn(async () => ({ mailDelivered: true, termsRequired: true })) }));
    fill();
    submit("注册");
    await screen.findByText(/新账号请到 ann@x.com 查收验证邮件/);
    expect(screen.queryByText(/请向管理员索取验证链接/)).toBeNull();
  });
});

describe("a site that does not require the terms yet (LEGAL off: GET /api/site and GET /api/me say termsRequired false)", () => {
  const OFF_SITE = { mailDelivered: false, termsRequired: false };

  it("registration shows no boxes and sends no acceptance", async () => {
    const api = outApi({ getSite: vi.fn(async () => OFF_SITE) });
    at("/register");
    mount(api);
    await screen.findByRole("button", { name: "注册" });
    await waitFor(() => expect(api.getSite).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText("Haiyo 只给 18 岁以上的人使用。")).toBeNull();
    for (const [label, value] of Object.entries({ 邀请码: "inv-1", 邮箱: "ann@x.com", 密码: "0123456789", 昵称: "小安", 账号名: "ann_1" })) typeInto(label, value);
    submit("注册");
    await screen.findByText("这个站点不发送邮件。新账号请向管理员索取验证链接。");
    expect(api.register).toHaveBeenCalledWith({ inviteCode: "inv-1", email: "ann@x.com", password: "0123456789", displayName: "小安", handle: "ann_1" });
    // The three pages are still linked.
    expectLegalLinks();
  });

  it("when GET /api/site fails, shows no boxes and the sign-up goes through (the service decides)", async () => {
    const api = outApi({ getSite: vi.fn(async () => Promise.reject(new ApiError(0, "network_error"))) });
    at("/register");
    mount(api);
    await screen.findByRole("button", { name: "注册" });
    await act(async () => {});
    expect(screen.queryByRole("checkbox")).toBeNull();
    for (const [label, value] of Object.entries({ 邀请码: "inv-1", 邮箱: "ann@x.com", 密码: "0123456789", 昵称: "小安", 账号名: "ann_1" })) typeInto(label, value);
    submit("注册");
    await screen.findByText(/新账号请到 ann@x.com 查收验证邮件/);
    expect(api.register).toHaveBeenCalledWith({ inviteCode: "inv-1", email: "ann@x.com", password: "0123456789", displayName: "小安", handle: "ann_1" });
  });

  it("on a site that requires them but has not said so yet, the refusal (400 terms_required) shows the boxes and keeps what was typed", async () => {
    const register = vi.fn().mockRejectedValueOnce(new ApiError(400, "terms_required")).mockResolvedValue({ ok: true });
    const api = outApi({ getSite: vi.fn(() => new Promise(() => {})), register });
    at("/register");
    mount(api);
    await screen.findByRole("button", { name: "注册" });
    expect(screen.queryByRole("checkbox")).toBeNull();
    for (const [label, value] of Object.entries({ 邀请码: "inv-1", 邮箱: "ann@x.com", 密码: "0123456789", 昵称: "小安", 账号名: "ann_1" })) typeInto(label, value);
    submit("注册");
    await screen.findByText("请先勾选下面两项，再注册。");
    expect(screen.getByRole("checkbox", { name: ADULT_LABEL })).toBeTruthy();
    expect(screen.getByLabelText("邮箱").value).toBe("ann@x.com");
    expect(screen.getByLabelText("账号名").value).toBe("ann_1");
    // Sent again without them: the boxes say what they need, and nothing is sent.
    submit("注册");
    await screen.findByText(ADULT_MISSING);
    expect(register).toHaveBeenCalledTimes(1);
    tickAcceptance();
    submit("注册");
    await screen.findByText(/新账号请到 ann@x.com 查收验证邮件/);
    expect(register).toHaveBeenLastCalledWith({ inviteCode: "inv-1", email: "ann@x.com", password: "0123456789", displayName: "小安", handle: "ann_1", ...ACCEPTANCE });
  });

  it("shows no boxes while it is not yet known whether the site requires them", async () => {
    at("/register");
    mount(outApi({ getSite: vi.fn(() => new Promise(() => {})) }));
    await screen.findByRole("button", { name: "注册" });
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("an account that has accepted nothing goes straight to the app: no question", async () => {
    mount(fakeApi({ getMe: vi.fn(async () => ({ ...ANN, termsRequired: false, termsAccepted: false })) }));
    await screen.findByTestId("app");
    expect(screen.queryByRole("heading", { name: "请确认条款" })).toBeNull();
    // (The layer starts in an effect, which may run a moment after the app is on screen: `closeWith4001`.)
    await waitFor(() => expect(layers[0].start).toHaveBeenCalledTimes(1));
  });

  it("a site that requires them says so, and the boxes are there", async () => {
    at("/register");
    mount(outApi({ getSite: vi.fn(async () => ({ mailDelivered: false, termsRequired: true })) }));
    expect(await screen.findByRole("checkbox", { name: ADULT_LABEL })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: AGREE_LABEL })).toBeTruthy();
  });
});
describe("an account asked to accept again (GET /api/me termsAccepted false)", () => {
  const NOT_ACCEPTED = { ...ANN, termsAccepted: false };
  const GATE = "请确认条款";
  async function gate(over = {}) {
    const api = fakeApi({ getMe: vi.fn(async () => NOT_ACCEPTED), acceptTerms: vi.fn(async () => ({ termsAccepted: true })), ...over });
    mount(api);
    await screen.findByRole("heading", { name: GATE });
    return api;
  }

  it("is asked before anything else: no app, no data layer, with the same two boxes and the three links", async () => {
    at("/chat/00000000-0000-4000-8000-0000000000c1");
    await gate();
    expect(screen.queryByTestId("app")).toBeNull();
    expect(layers[0].start).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: ADULT_LABEL })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: AGREE_LABEL })).toBeTruthy();
    expectLegalLinks();
    // The page asked for stays the address, to open once accepted.
    expect(place()).toBe("/chat/00000000-0000-4000-8000-0000000000c1");
  });

  it("names the third-party AI beside the agreement there too, and says in one line what the new versions changed", async () => {
    await gate();
    expect(screen.getByText(AI_LINE)).toBeTruthy();
    expect(document.body.textContent).toContain(`服务条款和隐私政策有了新版本：${LEGAL_CHANGES}`);
  });

  it("sends nothing until both are ticked; then records them and opens the app", async () => {
    const api = await gate();
    submit("同意并继续");
    await screen.findByText(ADULT_MISSING);
    expect(screen.getByText(AGREE_MISSING)).toBeTruthy();
    expect(api.acceptTerms).not.toHaveBeenCalled();
    tickAcceptance();
    submit("同意并继续");
    await screen.findByTestId("app");
    expect(api.acceptTerms).toHaveBeenCalledWith(ACCEPTANCE);
    await waitFor(() => expect(layers[0].start).toHaveBeenCalledTimes(1));
  });

  it("a refusal is shown on the form and the app stays closed", async () => {
    await gate({ acceptTerms: vi.fn(async () => Promise.reject(new ApiError(409, "terms_outdated"))) });
    tickAcceptance();
    submit("同意并继续");
    await screen.findByText("条款刚刚更新了，请刷新页面后再试。");
    expect(screen.queryByTestId("app")).toBeNull();
  });

  it("whoever does not want to accept can sign out from there", async () => {
    const api = await gate();
    fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "退出登录？" })).getByRole("button", { name: "退出登录" }));
    await screen.findByRole("button", { name: "登录" });
    expect(api.signOut).toHaveBeenCalledTimes(1);
    expect(place()).toBe("/signin");
  });

  it("signing in to such an account asks first, then opens the page that was asked for", async () => {
    const api = fakeApi({
      getMe: vi.fn().mockRejectedValueOnce(SIGNED_OUT()).mockResolvedValue(NOT_ACCEPTED),
      acceptTerms: vi.fn(async () => ({ termsAccepted: true })),
    });
    at("/chat/00000000-0000-4000-8000-0000000000c2");
    mount(api);
    await screen.findByRole("button", { name: "登录" });
    typeInto("邮箱", "ann@x.com");
    typeInto("密码", "correct horse");
    submit("登录");
    await screen.findByRole("heading", { name: GATE });
    tickAcceptance();
    submit("同意并继续");
    await screen.findByTestId("app");
    expect(place()).toBe("/chat/00000000-0000-4000-8000-0000000000c2");
  });
});

describe("verification landing", () => {
  it.each([outApi, fakeApi])("a failed verification stays failed on refresh", async (api) => {
    at("/verify?error=TOKEN_EXPIRED&token=discard");
    const first = mount(api());
    await screen.findByRole("heading", { name: "邮箱没有验证成功" });
    await waitFor(() => expect(location.search).not.toContain("token="));
    first.unmount();
    mount(api());
    await screen.findByRole("heading", { name: "邮箱没有验证成功" });
  });

  it("a bare verification page does not claim success", async () => {
    at("/verify");
    mount(outApi());
    await screen.findByRole("link", { name: "去登录" });
    expect(screen.queryByRole("heading", { name: "邮箱已验证" })).toBeNull();
  });

  it("a link opened in another browser than the one that registered is the sign-in, the address in its box and out of the address bar", async () => {
    at("/verify?verified=1#ann%2Bnew%40x.com");
    const seen = [];
    const api = outApi({ getMe: vi.fn(async () => (seen.push(location.href), Promise.reject(SIGNED_OUT()))) });
    mount(api);
    await screen.findByText("邮箱已验证，现在可以登录了。");
    expect(screen.getByRole("heading", { name: "登录 Haiyo" })).toBeTruthy();
    expect(screen.getByLabelText("邮箱").value).toBe("ann+new@x.com");
    expect(seen[0]).not.toContain("x.com");
    expect(location.href).not.toContain("x.com");
    expect(place()).toBe("/verify?verified=1");
    api.getMe = vi.fn(async () => ANN);
    typeInto("密码", "0123456789");
    submit("登录");
    await screen.findByTestId("app");
    expect(api.signIn.mock.calls[0][0]).toMatchObject({ email: "ann+new@x.com" });
    expect(place()).toBe("/");
  });

  it.each(["/verify?verified=1", "/verify?verified=1#%E4"])("%s: no address said, or none that can be read: the box is empty, the words are there", async (path) => {
    at(path);
    mount(outApi());
    await screen.findByText("邮箱已验证，现在可以登录了。");
    expect(screen.getByLabelText("邮箱").value).toBe("");
  });

  it.each(["/verify", "/verify?verified=1"])("%s for a signed-in visitor — the browser that registered is let in by its link — goes to the app", async (path) => {
    at(path);
    mount(fakeApi());
    await screen.findByTestId("app");
    expect(place()).toBe("/");
  });

  it("/?error=TOKEN_EXPIRED (where the service redirects a bad link) shows the failure and moves to /verify", async () => {
    at("/?error=TOKEN_EXPIRED");
    mount(outApi());
    const text = "验证链接已过期。请先试试登录；登录不了，就重新注册一次。";
    await screen.findByText(text);
    // Both ways on are there to press: the likelier first, as the card's button.
    expect(screen.getByRole("link", { name: "去登录" }).classList.contains("auth-submit")).toBe(true);
    expect(screen.getByRole("link", { name: "重新注册" }).getAttribute("href")).toBe("/register");
    await waitFor(() => expect(place()).toBe("/verify?error=TOKEN_EXPIRED"));
    expect(screen.getByText(text)).toBeTruthy();
  });

  it("a link whose pending account is gone offers registration", async () => {
    at("/verify?error=USER_NOT_FOUND");
    mount(outApi());
    await screen.findByRole("heading", { name: "邮箱没有验证成功" });
    fireEvent.click(screen.getByRole("link", { name: "重新注册" }));
    await screen.findByRole("button", { name: "注册" });
  });

  it("a link pressed in the very moment it is there leads on: the page puts its own address right before it is shown", async () => {
    at("/verify?error=USER_NOT_FOUND");
    const pressed = new MutationObserver(() => {
      const link = document.querySelector('a[href="/register"]');
      if (!link) return;
      pressed.disconnect();
      link.click();
    });
    pressed.observe(document.body, { childList: true, subtree: true });
    mount(outApi());
    await screen.findByRole("button", { name: "注册" });
    expect(place()).toBe("/register");
  });

  it.each([[outApi, true], [outApi, false], [fakeApi, true]])("an unusable invitation leads straight to registration with a new code", async (createApi, mailDelivered) => {
    at("/verify?error=INVITE_USED_UP");
    mount(createApi({ getSite: vi.fn(async () => ({ mailDelivered })) }));
    await screen.findByRole("heading", { name: "邮箱没有验证成功" });
    expect(screen.getByText(/新邀请码/)).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "重新注册" }));
    await screen.findByRole("button", { name: "注册" });
    expect(place()).toBe("/register");
  });

  it("/verify?error=INVALID_TOKEN shows the shared failure text", async () => {
    at("/verify?error=INVALID_TOKEN");
    mount(outApi());
    await screen.findByText(/验证链接无效或已被使用/);
  });
});

describe("what every account form's fields declare to the keyboard and to AutoFill", () => {
  // `username` made iOS withhold third-party keyboards on the e-mail field (WebKit reports it as a credential field): the e-mail fields say `email`.
  const SCREENS = [
    ["/signin", "登录", [["email", "email", "email", "email"], ["password", "password", "current-password", null]]],
    ["/forgot", "发送重置邮件", [["email", "email", "email", "email"]]],
    ["/register", "注册", [["inviteCode", "text", "off", null], ["email", "email", "email", "email"], ["password", "password", "new-password", null], ["displayName", "text", "nickname", null], ["handle", "text", "off", null]]],
    ["/reset-password?token=t0", "重置密码", [["password", "password", "new-password", null]]],
  ];
  for (const [path, button, expected] of SCREENS) {
    it(`${path}: type, autocomplete and inputmode of each field`, async () => {
      at(path);
      mount(outApi());
      await screen.findByRole("button", { name: button });
      const inputs = [...document.querySelectorAll("form input:not([type=checkbox])")];
      expect(inputs.map((el) => [el.name, el.type, el.getAttribute("autocomplete"), el.getAttribute("inputmode")])).toEqual(expected);
      for (const el of inputs) expect(el.getAttribute("autocomplete")).not.toBe("username");
    });
  }
});

describe("a password can be looked at while it is typed", () => {
  it.each([
    ["/signin", "登录", "密码", "current-password"],
    ["/register", "注册", "密码", "new-password"],
    ["/reset-password?token=t0", "重置密码", "新密码", "new-password"],
  ])("%s: an eye button shows it and hides it again, what was typed kept; sent, it is hidden", async (path, button, label, autocomplete) => {
    at(path);
    mount(outApi());
    await screen.findByRole("button", { name: button });
    typeInto(label, "0123 456789");
    const box = screen.getByLabelText(label);
    expect(box.type).toBe("password");
    const eye = screen.getByRole("button", { name: "显示密码" });
    // Not the form's own button: pressing it sends nothing.
    expect(eye.type).toBe("button");
    fireEvent.click(eye);
    expect([box.type, box.value, box.getAttribute("autocomplete")]).toEqual(["text", "0123 456789", autocomplete]);
    // Shown, it is no text for the keyboard to correct.
    expect([box.getAttribute("autocapitalize"), box.getAttribute("autocorrect"), box.getAttribute("spellcheck")]).toEqual(["none", "off", "false"]);
    fireEvent.click(screen.getByRole("button", { name: "隐藏密码" }));
    expect(box.type).toBe("password");
    // A browser offers to keep what is sent from a password box, not from a text box.
    fireEvent.click(screen.getByRole("button", { name: "显示密码" }));
    fireEvent.submit(box.form);
    await waitFor(() => expect(box.type).toBe("password"));
  });
});

describe("forgot and reset password", () => {
  it("forgot: validates the e-mail, then always shows the same confirmation", async () => {
    const api = outApi();
    at("/forgot");
    mount(api);
    await screen.findByRole("button", { name: "发送重置邮件" });
    submit("发送重置邮件");
    await screen.findByText("请输入邮箱");
    typeInto("邮箱", "nobody@x.com");
    submit("发送重置邮件");
    await screen.findByRole("heading", { name: "请查收邮箱" });
    expect(document.body.textContent).not.toMatch(/我们会发|已发送/);
    expect(screen.getByText(/1 小时后再/)).toBeTruthy();
    expect(api.requestPasswordReset).toHaveBeenCalledWith({ email: "nobody@x.com" });
  });

  it("修改密码, signed in: the same page by its own name, my address already in its box; the way back is into the app", async () => {
    // (Changed since this page was loaded, on another device: what the account has now is read as the page opens.)
    const api = fakeApi({ getMe: vi.fn(async () => ({ ...ANN, email: "ann.new@x.com" })).mockResolvedValueOnce({ ...ANN, email: "ann@x.com" }) });
    at("/forgot");
    mount(api);
    await screen.findByRole("heading", { name: "修改密码" });
    await waitFor(() => expect(screen.getByLabelText("邮箱").value).toBe("ann.new@x.com"));
    expect(screen.getByRole("link", { name: "进入应用" })).toBeTruthy();
    submit("发送重置邮件");
    await screen.findByRole("heading", { name: "请查收邮箱" });
    expect(api.requestPasswordReset).toHaveBeenCalledWith({ email: "ann.new@x.com" });
  });

  it("修改密码: an address that could not be read, or is read after I typed one, leaves the box as it is", async () => {
    const reading = deferred();
    const api = fakeApi({ getMe: vi.fn(() => reading.promise).mockResolvedValueOnce(ANN) });
    at("/forgot");
    mount(api);
    await screen.findByRole("heading", { name: "修改密码" });
    typeInto("邮箱", "typed@x.com");
    await act(async () => reading.resolve({ ...ANN, email: "ann@x.com" }));
    expect(screen.getByLabelText("邮箱").value).toBe("typed@x.com");
    cleanup();
    at("/forgot");
    mount(fakeApi({ getMe: vi.fn(async () => Promise.reject(new ApiError(0, "network_error"))).mockResolvedValueOnce(ANN) }));
    await screen.findByRole("heading", { name: "修改密码" });
    expect(screen.getByLabelText("邮箱").value).toBe("");
  });

  it.each([outApi, fakeApi])("forgot: when the page could not learn whether the site sends mail, it promises none and names the other way", async (createApi) => {
    const api = createApi({ getSite: vi.fn(async () => Promise.reject(new ApiError(503, "internal"))) });
    at("/forgot");
    mount(api);
    await screen.findByRole("button", { name: "发送重置邮件" });
    expect(document.body.textContent).not.toContain("会发到你的邮箱");
    typeInto("邮箱", "nobody@x.com");
    submit("发送重置邮件");
    await screen.findByText("如已注册，请到邮箱里找重置邮件，链接 1 小时内有效。没有收到，请向管理员索取重置链接。");
    expect(screen.getByRole("heading", { name: "重置密码" })).toBeTruthy();
    expect(screen.queryByText(/请查收/)).toBeNull();
  });

  it("forgot: on a site that sends no mail the confirmation says so, the same for every address", async () => {
    const api = outApi({ getSite: vi.fn(async () => ({ mailDelivered: false })) });
    at("/forgot");
    mount(api);
    await screen.findByRole("button", { name: "发送重置邮件" });
    typeInto("邮箱", "nobody@x.com");
    submit("发送重置邮件");
    // A reset asks the administrator for a reset link, not a verification link (the forgot form's lead says the same).
    await screen.findByText("这个站点不发送邮件。如已注册，请向管理员索取重置链接。");
    expect(document.body.textContent).not.toMatch(/我们会发送|查收|验证链接/);
    expect(api.requestPasswordReset).toHaveBeenCalledWith({ email: "nobody@x.com" });
  });

  it("on a site that sends no mail: sign-in's not-verified error, a bad verification link and the forgot form's lead promise no mail", async () => {
    const noMail = { getSite: vi.fn(async () => ({ mailDelivered: false })) };
    at("/signin");
    // The sign-in page asks the site in an effect after it is drawn, and words a refusal by what it knows when the refusal comes: the
    // answer is given (and drawn) before the form is sent — sent first, on a busy machine, the refusal was the one of a site that mails.
    const site = deferred();
    const getSite = vi.fn(() => site.promise);
    mount(outApi({ getSite, signIn: vi.fn(async () => Promise.reject(new ApiError(403, "email_not_verified"))) }));
    await screen.findByRole("button", { name: "登录" });
    await waitFor(() => expect(getSite).toHaveBeenCalled());
    await act(async () => site.resolve({ mailDelivered: false }));
    typeInto("邮箱", "ann@x.com");
    typeInto("密码", "0123456789");
    submit("登录");
    await screen.findByText("这个站点不发送邮件，请向管理员索取验证链接。");
    cleanup();
    at("/verify?error=TOKEN_EXPIRED");
    mount(outApi(noMail));
    await screen.findByText("验证链接已过期或无效。这个站点不发送邮件，请向管理员索取新的验证链接。");
    expect(document.body.textContent).not.toContain("重新发送");
    cleanup();
    at("/forgot");
    mount(outApi(noMail));
    await screen.findByText("输入登录用的邮箱。这个站点不发送邮件，提交后请向管理员索取重置链接。");
  });

  it("forgot: rate_limited is shown instead", async () => {
    at("/forgot");
    mount(outApi({ requestPasswordReset: vi.fn(async () => Promise.reject(new ApiError(429, "rate_limited"))) }));
    await screen.findByRole("button", { name: "发送重置邮件" });
    typeInto("邮箱", "a@x.com");
    submit("发送重置邮件");
    await screen.findByText("操作太频繁了，请稍等一分钟再试。");
  });

  it("reset: the token is out of the address bar before any request, and is sent with the new password", async () => {
    let addressWhenMeAsked = null;
    const api = outApi({
      getMe: vi.fn(async () => {
        addressWhenMeAsked = place();
        throw SIGNED_OUT();
      }),
    });
    at("/reset-password?token=tok-123");
    mount(api);
    await screen.findByRole("button", { name: "重置密码" });
    expect(addressWhenMeAsked).toBe("/reset-password");
    expect(place()).toBe("/reset-password");
    expect(screen.getByLabelText("新密码").getAttribute("autocomplete")).toBe("new-password");

    typeInto("新密码", "short");
    submit("重置密码");
    await screen.findByText("密码至少 10 位");
    expect(api.resetPassword).not.toHaveBeenCalled();

    typeInto("新密码", "a-long-new-password");
    submit("重置密码");
    await screen.findByText("密码已重置，请用新密码登录。");
    expect(api.resetPassword).toHaveBeenCalledWith({ newPassword: "a-long-new-password", token: "tok-123" });
    // (The page stays; its address is the sign-in's, in the place of the used link's.)
    expect(place()).toBe("/signin");
    const entries = window.history.length;
    fireEvent.click(screen.getByRole("link", { name: "去登录" }));
    await screen.findByRole("button", { name: "登录" });
    expect([place(), window.history.length]).toEqual(["/signin", entries]);
  });

  it("reset by the link that changes the e-mail back: the address to sign in with from now on is named", async () => {
    at("/reset-password?token=tok-back");
    mount(outApi({ resetPassword: vi.fn(async () => ({ status: true, email: "old@x.com", disconnected: true })) }));
    await screen.findByRole("button", { name: "重置密码" });
    typeInto("新密码", "a-long-new-password");
    submit("重置密码");
    await screen.findByText("密码已重置，请用新密码登录。登录邮箱已换回 old@x.com，请用它登录。之前连接的电脑和助手也已断开，登录后需要重新连接。");
  });

  it("…whose address is another account's by now: says what to do first, and the same link is sent again after it", async () => {
    const resetPassword = vi.fn(async () => ({ status: true, email: "old@x.com" })).mockRejectedValueOnce(new ApiError(400, "email_taken"));
    at("/reset-password?token=tok-back");
    mount(outApi({ resetPassword }));
    await screen.findByRole("button", { name: "重置密码" });
    typeInto("新密码", "a-long-new-password");
    submit("重置密码");
    await screen.findByText(/先登录那个账号，把它换成别的邮箱，再来用这个链接/);
    submit("重置密码");
    await screen.findByText(/登录邮箱已换回 old@x.com/);
    expect(resetPassword.mock.calls.map(([body]) => body.token)).toEqual(["tok-back", "tok-back"]);
  });

  it("reset done where I am signed in: its page stays though the reset ended that session, and is not found again after going elsewhere", async () => {
    at("/reset-password?token=tok-123");
    mount(fakeApi());
    await screen.findByRole("button", { name: "重置密码" });
    await waitFor(() => expect(layers[0].start).toHaveBeenCalled());
    const entries = window.history.length;
    typeInto("新密码", "a-long-new-password");
    submit("重置密码");
    await screen.findByText("密码已重置，请用新密码登录。");
    expect([place(), window.history.length]).toEqual(["/signin", entries]);
    await closeWith4001(layers[0]);
    expect(screen.getByRole("heading", { name: "密码已重置" })).toBeTruthy();
    const go = (path) =>
      act(() => {
        window.history.replaceState(null, "", path);
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
    go("/forgot");
    await screen.findByRole("button", { name: "发送重置邮件" });
    go("/signin");
    await screen.findByRole("button", { name: "登录" });
  });

  it("reset: the page loaded again before the password is set still has its link; once it is set, the sign-in is loaded", async () => {
    /** The page as a phone loads it again: its modules anew, the address and the tab's storage as they were. */
    const loadedAgain = async (api) => {
      cleanup();
      vi.resetModules();
      const { AuthRoot: Again } = await import("../src/auth/AuthRoot.jsx");
      render(<Again api={api} createLayer={() => fakeLayer()}>{() => <p data-testid="app" />}</Again>);
    };
    at("/reset-password?token=tok-123");
    mount(outApi());
    await screen.findByRole("button", { name: "重置密码" });
    const api = outApi();
    await loadedAgain(api);
    await screen.findByRole("button", { name: "重置密码" });
    expect(place()).toBe("/reset-password");
    // (Left for the sign-in by mistake, and back: the link still works too.)
    const entry = window.history.state;
    fireEvent.click(screen.getByRole("link", { name: "回到登录" }));
    await screen.findByRole("button", { name: "登录" });
    act(() => {
      window.history.replaceState(entry, "", "/reset-password");
      window.dispatchEvent(new PopStateEvent("popstate", { state: entry }));
    });
    await screen.findByRole("button", { name: "重置密码" });
    typeInto("新密码", "a-long-new-password");
    submit("重置密码");
    await screen.findByText("密码已重置，请用新密码登录。");
    expect(api.resetPassword).toHaveBeenCalledWith({ newPassword: "a-long-new-password", token: "tok-123" });
    await loadedAgain(outApi());
    await screen.findByRole("button", { name: "登录" });
  });

  it("reset: back on the page of an older link and loaded again, it never takes the token of the newer one", async () => {
    at("/reset-password?token=tok-of-ann");
    mount(outApi());
    await screen.findByRole("button", { name: "重置密码" });
    const older = window.history.state;
    cleanup();
    vi.resetModules();
    const { captureResetToken } = await import("../src/auth/router.js");
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_000);
    at("/reset-password?token=tok-of-bo");
    expect(captureResetToken()).toBe("tok-of-bo");
    Date.now.mockRestore();
    vi.resetModules();
    const { AuthRoot: Again } = await import("../src/auth/AuthRoot.jsx");
    window.history.replaceState(older, "", "/reset-password");
    render(<Again api={outApi()} createLayer={() => fakeLayer()}>{() => <p data-testid="app" />}</Again>);
    await screen.findByText("链接无效或已过期，请重新申请。");
  });

  it("reset: an owner whose computer or assistant was connected is told to connect it again", async () => {
    at("/reset-password?token=tok-123");
    mount(outApi({ resetPassword: vi.fn(async () => ({ status: true, disconnected: true })) }));
    await screen.findByRole("button", { name: "重置密码" });
    typeInto("新密码", "a-long-new-password");
    submit("重置密码");
    await screen.findByText("密码已重置，请用新密码登录。之前连接的电脑和助手也已断开，登录后需要重新连接。");
  });

  it.each([outApi, fakeApi])("an invalid reset link leads to a new request even if already signed in", async (createApi) => {
    at("/reset-password?token=spent");
    const api = createApi({ resetPassword: vi.fn(async () => Promise.reject(new ApiError(400, "invalid_token"))) });
    mount(api);
    await screen.findByRole("button", { name: "重置密码" });
    typeInto("新密码", "a-long-new-password");
    submit("重置密码");
    await screen.findByText("链接无效或已过期，请重新申请。");
    expect(screen.queryByLabelText("新密码")).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "重新申请" }));
    await screen.findByRole("button", { name: "发送重置邮件" });
    typeInto("邮箱", "a@x.com");
    submit("发送重置邮件");
    await screen.findByRole("heading", { name: "请查收邮箱" });
    expect(api.requestPasswordReset).toHaveBeenCalledWith({ email: "a@x.com" });
  });

  it("reset: with no token there is no form, only a way to ask again", async () => {
    at("/reset-password");
    mount(outApi());
    await screen.findByText("链接无效或已过期，请重新申请。");
    expect(screen.queryByLabelText("新密码")).toBeNull();
    expect(screen.getByRole("link", { name: "重新申请" }).getAttribute("href")).toBe("/forgot");
    expect(screen.getByRole("link", { name: "重新申请" }).classList.contains("auth-submit")).toBe(true);
    // (The password may have been set by this very link already.)
    fireEvent.click(screen.getByRole("link", { name: "去登录" }));
    await screen.findByRole("button", { name: "登录" });
  });

  it("reset: a link that is no good, where I am signed in, leads back into the app", async () => {
    at("/reset-password");
    mount(fakeApi());
    await screen.findByText("链接无效或已过期，请重新申请。");
    fireEvent.click(await screen.findByRole("link", { name: "进入应用" }));
    await screen.findByTestId("app");
  });
});

describe("session lifecycle", () => {
  function SignOutProbe() {
    const session = useSession();
    return <button type="button" onClick={() => session.signOut()}>probe-sign-out</button>;
  }
  const stubFetch = (status, error) => vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error }), { status }));

  it("signing out calls the service, stops the data layer and shows /signin", async () => {
    const api = fakeApi();
    mount(api, () => <SignOutProbe />);
    fireEvent.click(await screen.findByText("probe-sign-out"));
    await screen.findByRole("button", { name: "登录" });
    expect(api.signOut).toHaveBeenCalledTimes(1);
    expect(layers[0].stop).toHaveBeenCalledTimes(1);
    expect(layers[0].forgetUnsent).toHaveBeenCalledTimes(1); // (nothing I had not sent stays in the browser: unsent.test.js)
    expect(place()).toBe("/signin");
    expect(screen.queryByText(EXPIRED_NOTICE)).toBeNull();
  });

  it("sign-out forgets what was typed in a form at once, in the storage too; until then it is this account's alone", async () => {
    const api = fakeApi();
    mount(api, () => <SignOutProbe />);
    await screen.findByText("probe-sign-out");
    saveDraft("new", { f: { name: "x" }, models: [] });
    draftsOf(BO.id);
    expect(peekDraft("new")).toBeNull();
    draftsOf(ANN.id);
    expect(peekDraft("new")).toEqual({ f: { name: "x" }, models: [] });
    const stored = () => Object.keys({ ...sessionStorage }).filter((key) => key.startsWith("haiyo.form."));
    expect(stored()).toEqual([`haiyo.form.${ANN.id}.new`]);
    fireEvent.click(await screen.findByText("probe-sign-out"));
    await screen.findByRole("button", { name: "登录" });
    expect(draftKeys()).toEqual([]);
    expect(peekDraft("new")).toBeNull();
    expect(stored()).toEqual([]);
  });

  it("a sign-out does not hand this account's page to whoever signs in next", async () => {
    at("/chat/00000000-0000-4000-8000-0000000000c1");
    const api = fakeApi();
    mount(api, () => <SignOutProbe />);
    fireEvent.click(await screen.findByText("probe-sign-out"));
    await screen.findByRole("button", { name: "登录" });
    expect(takeReturn()).toBeNull();
  });

  it("the 4001 close the service sends on sign-out, arriving before the answer, is not an expiry", async () => {
    let answer;
    const api = fakeApi({ signOut: vi.fn(() => new Promise((resolve) => (answer = resolve))) });
    mount(api, () => <SignOutProbe />);
    fireEvent.click(await screen.findByText("probe-sign-out"));
    await waitFor(() => expect(api.signOut).toHaveBeenCalled());
    await closeWith4001(layers[0]);
    await act(async () => answer({ success: true }));
    await screen.findByRole("button", { name: "登录" });
    expect(screen.queryByText(EXPIRED_NOTICE)).toBeNull();
    expect(layers[0].stop).toHaveBeenCalledTimes(1);
  });

  it("a failed sign-out clears the flag: a later 4001 is an expiry again", async () => {
    const api = fakeApi({ signOut: vi.fn(async () => Promise.reject(new ApiError(0, "network_error"))) });
    mount(api, () => <SignOutProbe />);
    fireEvent.click(await screen.findByText("probe-sign-out"));
    await waitFor(() => expect(api.signOut).toHaveBeenCalled());
    await act(async () => {});
    await closeWith4001(layers[0]);
    await screen.findByText(EXPIRED_NOTICE);
  });

  it("a 401 answered after the session ended and a new one began does not end the new one", async () => {
    const getMe = vi.fn().mockResolvedValueOnce(ANN);
    mount(fakeApi({ getMe }));
    await screen.findByTestId("app");
    let release;
    vi.stubGlobal("fetch", () => new Promise((resolve) => (release = () => resolve(new Response(JSON.stringify({ error: "unauthenticated" }), { status: 401 })))));
    const stale = request("GET", "/api/sync").catch(() => {});
    await closeWith4001(layers[0]);
    await screen.findByRole("button", { name: "登录" });
    getMe.mockResolvedValueOnce(ANN);
    typeInto("邮箱", "ann@x.com");
    typeInto("密码", "correct horse");
    submit("登录");
    await screen.findByTestId("app");
    await act(async () => {
      release();
      await stale;
    });
    expect(screen.getByTestId("app")).toBeTruthy();
    expect(layers[0].stop).toHaveBeenCalledTimes(1);
  });

  it("the sign-out button in Settings does the same", async () => {
    const api = fakeApi();
    mount(api, () => (
      <StoreProvider initialState={emptyState(me)}>
        <SettingsMain />
      </StoreProvider>
    ));
    fireEvent.click(await screen.findByRole("button", { name: "退出登录" }));
    expect(api.signOut).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog", { name: "退出登录？" })).getByRole("button", { name: "退出登录" }));
    await screen.findByRole("button", { name: "登录" });
    expect(api.signOut).toHaveBeenCalledTimes(1);
    expect(layers[0].stop).toHaveBeenCalledTimes(1);
  });

  it("on a phone the Settings list itself has 退出登录 (the profile page is not where one looks); a wide screen has it on the profile page only", async () => {
    const api = fakeApi();
    window.matchMedia = (query) => ({ matches: query.startsWith("(max-width"), media: query, addEventListener() {}, removeEventListener() {} });
    try {
      mount(api, () => (
        <StoreProvider initialState={emptyState(me)}>
          <SettingsList />
        </StoreProvider>
      ));
      fireEvent.click(await screen.findByRole("button", { name: "退出登录" }));
      expect(api.signOut).not.toHaveBeenCalled();
      fireEvent.click(within(screen.getByRole("dialog", { name: "退出登录？" })).getByRole("button", { name: "退出登录" }));
      await screen.findByRole("button", { name: "登录" });
      expect(api.signOut).toHaveBeenCalledTimes(1);
    } finally {
      delete window.matchMedia;
    }
    cleanup();
    mount(fakeApi(), () => (
      <StoreProvider initialState={emptyState(me)}>
        <SettingsList />
      </StoreProvider>
    ));
    await screen.findByText("设置");
    expect(screen.queryByRole("button", { name: "退出登录" })).toBeNull();
  });

  it("Settings shows no sign-out button outside the sign-in gate", () => {
    render(
      <StoreProvider initialState={emptyState(me)}>
        <SettingsMain />
      </StoreProvider>,
    );
    expect(screen.queryByRole("button", { name: "退出登录" })).toBeNull();
  });

  it("a failed sign-out request (network) keeps the session and the data layer", async () => {
    const api = fakeApi({ signOut: vi.fn(async () => Promise.reject(new ApiError(0, "network_error"))) });
    mount(api, () => <SignOutProbe />);
    fireEvent.click(await screen.findByText("probe-sign-out"));
    await waitFor(() => expect(api.signOut).toHaveBeenCalled());
    expect(screen.getByText("probe-sign-out")).toBeTruthy();
    expect(layers[0].stop).not.toHaveBeenCalled();
  });

  it("a 401 from a non-auth request stops the layer and shows /signin once, with a notice", async () => {
    mount(fakeApi());
    await screen.findByTestId("app");
    stubFetch(401, "unauthenticated");
    await act(async () => {
      await request("GET", "/api/sync").catch(() => {});
    });
    await screen.findByRole("button", { name: "登录" });
    expect(layers[0].stop).toHaveBeenCalledTimes(1);
    expect(place()).toBe("/signin");
    expect(screen.getByText(EXPIRED_NOTICE)).toBeTruthy();
  });

  it("a 403 terms_required from any request (a tab open when a new version came in) stops the app and asks; accepting brings it back", async () => {
    const api = fakeApi({ acceptTerms: vi.fn(async () => ({ termsAccepted: true })) });
    mount(api);
    await screen.findByTestId("app");
    at("/chat/00000000-0000-4000-8000-0000000000c3");
    stubFetch(403, "terms_required");
    await act(async () => {
      await request("POST", "/api/ws-ticket").catch(() => {});
    });
    await screen.findByRole("heading", { name: "请确认条款" });
    expect(screen.queryByTestId("app")).toBeNull();
    expect(layers[0].stop).toHaveBeenCalledTimes(1);
    // Still signed in, on the same page: nothing about an expired session.
    expect(screen.queryByText(EXPIRED_NOTICE)).toBeNull();
    expect(place()).toBe("/chat/00000000-0000-4000-8000-0000000000c3");
    tickAcceptance();
    submit("同意并继续");
    await screen.findByTestId("app");
    expect(api.acceptTerms).toHaveBeenCalledWith(ACCEPTANCE);
    // (The layer starts in an effect, which may run a moment after the app is on screen: `closeWith4001`.)
    await waitFor(() => expect(layers[0].start).toHaveBeenCalledTimes(2));
  });

  it("a 403 terms_required of a session that has already ended is not a question", async () => {
    mount(fakeApi());
    await screen.findByTestId("app");
    stubFetch(403, "terms_required");
    let pending;
    await act(async () => {
      pending = request("GET", "/api/sync");
      bumpSessionEpoch();
      await pending.catch(() => {});
    });
    expect(screen.getByTestId("app")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "请确认条款" })).toBeNull();
  });

  it("a wrong password (401 from /api/auth/*) does not end anything", async () => {
    at("/signin");
    mount(outApi());
    await screen.findByRole("button", { name: "登录" });
    stubFetch(401, "invalid_email_or_password");
    await act(async () => {
      await request("POST", "/api/auth/sign-in/email", {}).catch(() => {});
    });
    expect(screen.queryByText(EXPIRED_NOTICE)).toBeNull();
    expect(screen.getByRole("button", { name: "登录" })).toBeTruthy();
  });

  it("a socket close 4001 (the layer's onSignedOut) stops the layer and shows /signin with the notice", async () => {
    mount(fakeApi());
    await screen.findByTestId("app");
    await closeWith4001(layers[0]);
    await screen.findByRole("button", { name: "登录" });
    expect(layers[0].stop).toHaveBeenCalledTimes(1);
    expect(place()).toBe("/signin");
    expect(screen.getByText(EXPIRED_NOTICE)).toBeTruthy();
  });

  it("a sync for another account than the layer runs for (T2 fix 2, R4): that account gets a layer of its own — the app mounted again, nothing typed in a form kept", async () => {
    mount(fakeApi());
    await screen.findByTestId("app");
    await waitFor(() => expect(layers[0].start).toHaveBeenCalled());
    // The layer runs for the account the gate confirmed.
    expect(layers[0].start.mock.calls[0][0]).toMatchObject({ accountId: ANN.id });
    saveDraft("provider:new", { apiKey: "sk-of-ann" });
    act(() => layers[0].answeredFor(BO));
    await waitFor(() => expect(screen.getByTestId("app").dataset.key).toBe("1"));
    expect(layers[0].stop).toHaveBeenCalledTimes(1);
    expect(layers).toHaveLength(2);
    expect(layers[1].start.mock.calls[0][0]).toMatchObject({ accountId: BO.id });
    expect(peekDraft("provider:new")).toBeNull();
  });

  /** AuthRoot over real data layers (fake transports whose sync answers for `me`), with `getMe` its reading of who is signed in. */
  async function withRealLayers(getMe) {
    const made = [];
    const createReal = () => {
      const layer = createDataLayer({ transport: fakeTransport({ sync: () => ({ ...syncOf([]), me: ANN }) }), api: {}, timers: fakeTimers(), random: () => 0.5 });
      made.push(layer);
      return layer;
    };
    render(
      <AuthRoot api={fakeApi({ getMe })} createLayer={createReal}>
        {(layer, key) => <div data-testid="app" data-key={key} />}
      </AuthRoot>,
    );
    await screen.findByTestId("app");
    await act(async () => {
      await settle();
    });
    expect(made[0].getSnapshot().connection).toBe("live");
    return made;
  }
  /** One of the layer's requests, refused by the service for the account it names (409 account_changed): it never settles. */
  function refusedForTheAccount() {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "account_changed" }), { status: 409, headers: { "content-type": "application/json" } })));
    request("GET", "/api/agents").catch(() => {});
  }

  it("a retired layer is never used again: 409, the gate shows it is loading, who is signed in reads 401, the same account signs in again — a fresh layer, live (T2 fix 4, U1)", async () => {
    const reading = deferred();
    const getMe = vi.fn().mockResolvedValueOnce(ANN).mockReturnValueOnce(reading.promise).mockResolvedValueOnce(ANN);
    const made = await withRealLayers(getMe);
    try {
      refusedForTheAccount();
      // Retired: not the old account's screen any more, but the gate's loading.
      await waitFor(() => expect(screen.getByRole("status").textContent).toBe("正在加载…"));
      expect(screen.queryByTestId("app")).toBeNull();
      await act(async () => reading.reject(new ApiError(401, "unauthenticated")));
      await screen.findByRole("button", { name: "登录" });
      typeInto("邮箱", ANN.email);
      typeInto("密码", "correct horse");
      submit("登录");
      await screen.findByTestId("app");
      await act(async () => {
        await settle();
      });
      expect(made).toHaveLength(2);
      expect(made[1].getSnapshot().connection).toBe("live");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a retired layer is never used again: 409, who is signed in cannot be read, 重试 — the same account, a fresh layer, live (T2 fix 4, U1)", async () => {
    const getMe = vi.fn().mockResolvedValueOnce(ANN).mockRejectedValueOnce(new ApiError(0, "network_error")).mockResolvedValueOnce(ANN);
    const made = await withRealLayers(getMe);
    try {
      refusedForTheAccount();
      fireEvent.click(await screen.findByRole("button", { name: "重试" }));
      await screen.findByTestId("app");
      await act(async () => {
        await settle();
      });
      expect(made).toHaveLength(2);
      expect(made[1].getSnapshot().connection).toBe("live");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the terms form is the session's: a 409 account_changed on its submit, then another account confirmed with the terms still to accept, gives that account a fresh form (T2 fix 4, U2)", async () => {
    const NOT_YET = { termsAccepted: false, termsRequired: true };
    const getMe = vi.fn().mockResolvedValueOnce({ ...ANN, ...NOT_YET }).mockResolvedValueOnce({ ...BO, ...NOT_YET });
    // The acceptance goes out as ann's, while the browser now sends bo's cookie: the service refuses it for the account it names.
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "account_changed" }), { status: 409, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      mount(fakeApi({ getMe, acceptTerms: (body) => request("POST", "/api/me/terms", body) }));
      expect(await screen.findByRole("heading", { name: "请确认条款" })).toBeTruthy();
      tickAcceptance();
      submit("同意并继续");
      await waitFor(() => expect(getMe).toHaveBeenCalledTimes(2));
      // bo's own form: nothing ticked, nothing being sent.
      const button = await screen.findByRole("button", { name: "同意并继续" });
      expect(button.disabled).toBe(false);
      expect(screen.getByRole("checkbox", { name: ADULT_LABEL }).checked).toBe(false);
      expect(screen.getByRole("checkbox", { name: AGREE_LABEL }).checked).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("an answer for another account anywhere (409 account_changed: the memory settings' GET /api/me among them) retires the layer at once and confirms who is signed in: their own layer, the app mounted again (T2 fix 3, S1)", async () => {
    const getMe = vi.fn().mockResolvedValueOnce(ANN).mockResolvedValueOnce(BO);
    mount(fakeApi({ getMe }));
    await screen.findByTestId("app");
    await waitFor(() => expect(layers[0].start).toHaveBeenCalled());
    // The layer's own request, as the browser now sends someone else's cookie: the service refuses it for the account it names.
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "account_changed" }), { status: 409, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      let settled = false;
      request("GET", "/api/me").then(
        () => (settled = true),
        () => (settled = true),
      );
      await waitFor(() => expect(screen.getByTestId("app").dataset.key).toBe("1"));
      // The new layer starts in an effect of that render (AuthRoot's `layer.start`), which React flushes in a later task than the commit
      // that `waitFor` saw — this update came from a promise, outside act: wait for the start itself, as for the first layer above.
      await waitFor(() => expect(layers[1]?.start).toHaveBeenCalled());
      expect(fetchMock.mock.calls[0][1].headers["X-Account"]).toBe(ANN.id);
      // Retired before who is signed in was asked (nothing of it is applied, nobody is signed out by it from then on).
      expect(layers[0].retire.mock.invocationCallOrder[0]).toBeLessThan(getMe.mock.invocationCallOrder[1]);
      expect(getMe).toHaveBeenLastCalledWith({ anyAccount: true });
      expect(layers[1].start.mock.calls[0][0]).toMatchObject({ accountId: BO.id });
      expect(settled).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("with real data layers: A's layer hears a sync for B, B gets a layer of its own whose catalogue is asked for, and A's late 401 signs nobody out (T2 fix 3, S1)", async () => {
    let as = ANN.id;
    const transports = [];
    const clocks = [];
    const pendingMe = deferred();
    const realLayer = () => {
      const t = fakeTransport({ sync: () => ({ ...syncOf([]), me: as === ANN.id ? ANN : BO }) });
      const timers = fakeTimers();
      transports.push(t);
      clocks.push(timers);
      return createDataLayer({ transport: t, api: { getMe: () => pendingMe.promise }, timers, random: () => 0.5 });
    };
    const made = [];
    render(
      <AuthRoot api={fakeApi()} createLayer={() => (made.push(realLayer()), made.at(-1))}>
        {(layer, key) => <div data-testid="app" data-key={key} />}
      </AuthRoot>,
    );
    await screen.findByTestId("app");
    await act(async () => {
      await settle();
    });
    expect(made[0].getSnapshot().connection).toBe("live");
    let settings;
    act(() => {
      settings = made[0].actions.loadMemorySettings();
    });
    as = BO.id;
    await act(async () => {
      transports[0].socket.drop(1006);
      clocks[0].advance(clocks[0].delays()[0]);
      await settle();
    });
    await waitFor(() => expect(screen.getByTestId("app").dataset.key).toBe("1"));
    await act(async () => {
      await settle();
    });
    expect(transports[1].agentLog).toContain("models");
    await act(async () => {
      pendingMe.reject(new ApiError(401, "unauthenticated"));
      await settings;
      await settle();
    });
    expect(screen.getByTestId("app").dataset.key).toBe("1");
    expect(made[1].getSnapshot().connection).toBe("live");
  });

  it("the same account signing in again keeps the data layer (its drafts); another account gets a fresh one", async () => {

    const getMe = vi.fn().mockResolvedValueOnce(ANN);
    mount(fakeApi({ getMe }));
    await screen.findByTestId("app");
    expect(screen.getByTestId("app").dataset.key).toBe("0");

    const signInAs = async (who) => {
      await closeWith4001(layers[layers.length - 1]);
      await screen.findByRole("button", { name: "登录" });
      getMe.mockResolvedValueOnce(who);
      typeInto("邮箱", who.email);
      typeInto("密码", "correct horse");
      submit("登录");
      await screen.findByTestId("app");
    };

    // (A layer starts and stops in an effect, which may run a moment after the app is on screen: `closeWith4001`.)
    await signInAs(ANN);
    expect(layers).toHaveLength(1);
    await waitFor(() => expect(layers[0].start).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("app").dataset.key).toBe("0");

    await signInAs(BO);
    expect(layers.length).toBeGreaterThanOrEqual(2);
    expect(screen.getByTestId("app").dataset.key).toBe("1");
    await waitFor(() => expect(layers[layers.length - 1].start).toHaveBeenCalledTimes(1));
    expect(layers[0].stop).toHaveBeenCalledTimes(2);
  });
});

describe.each([
  ["an Agent's", "/a/00000000-0000-4000-8000-0000000000b6"],
  ["a person's, as in their QR code", "/u/00000000-0000-4000-8000-0000000000a7"],
])("a share link (%s) opened signed out (find-agent D3): its page after the sign-in, the sign-up and the terms", (_whose, LINK) => {
  const signInApi = (over) => fakeApi({ getMe: vi.fn().mockRejectedValueOnce(SIGNED_OUT()).mockResolvedValue(ANN), ...over });
  const signIn = async () => {
    typeInto("邮箱", "ann@x.com");
    typeInto("密码", "correct horse");
    submit("登录");
    await screen.findByTestId("app");
  };
  /** A signed-out visit of the link: the sign-in page, the link kept. Then the tab is gone (a reload, or the mail opened another). */
  const visitedSignedOut = async () => {
    at(LINK);
    mount(outApi());
    await screen.findByRole("button", { name: "登录" });
    expect(place()).toBe("/signin");
    // (Kept where another tab of this browser finds it: the page of the verification mail is one.)
    expect(JSON.parse(localStorage.getItem(RETURN_KEY) ?? "null")?.path).toBe(LINK);
    cleanup();
  };
  afterEach(() => localStorage.clear());

  it("signed in from another tab (the sign-in page reloaded): the link's page", async () => {
    await visitedSignedOut();
    at("/signin");
    mount(signInApi());
    await screen.findByRole("button", { name: "登录" });
    await signIn();
    expect(place()).toBe(LINK);
    // (Followed, so gone: nobody's next sign-in is sent there again.)
    expect(localStorage.getItem(RETURN_KEY)).toBeNull();
  });

  it("an unrelated signed-out visit (the list's address) leaves it kept", async () => {
    await visitedSignedOut();
    at("/");
    mount(outApi());
    await screen.findByRole("button", { name: "登录" });
    cleanup();
    at("/signin");
    mount(signInApi());
    await screen.findByRole("button", { name: "登录" });
    await signIn();
    expect(place()).toBe(LINK);
  });

  it("kept for an hour: 59 minutes later it is followed", async () => {
    localStorage.setItem(RETURN_KEY, JSON.stringify({ path: LINK, at: Date.now() - 59 * 60 * 1000 }));
    at("/signin");
    mount(signInApi());
    await screen.findByRole("button", { name: "登录" });
    await signIn();
    expect(place()).toBe(LINK);
  });

  it("after registering: the verification mail's page, the sign-in on it, then the link's page", async () => {
    await visitedSignedOut();
    at("/verify?verified=1");
    mount(signInApi());
    await screen.findByText("邮箱已验证，现在可以登录了。");
    await signIn();
    expect(place()).toBe(LINK);
  });

  it("after registering, the mail opened in the same browser: its link signs in, and the link's page is there at once", async () => {
    await visitedSignedOut();
    at("/verify?verified=1");
    mount(fakeApi());
    await screen.findByTestId("app");
    expect(place()).toBe(LINK);
  });

  it("an account asked to accept the terms first: the question, then the link's page", async () => {
    await visitedSignedOut();
    at("/signin");
    mount(fakeApi({ getMe: vi.fn().mockRejectedValueOnce(SIGNED_OUT()).mockResolvedValue({ ...ANN, termsAccepted: false }), acceptTerms: vi.fn(async () => ({ termsAccepted: true })) }));
    await screen.findByRole("button", { name: "登录" });
    typeInto("邮箱", "ann@x.com");
    typeInto("密码", "correct horse");
    submit("登录");
    await screen.findByRole("heading", { name: "请确认条款" });
    tickAcceptance();
    submit("同意并继续");
    await screen.findByTestId("app");
    expect(place()).toBe(LINK);
  });

  it("taken once: the next sign-in is the list", async () => {
    await visitedSignedOut();
    at("/signin");
    mount(signInApi());
    await screen.findByRole("button", { name: "登录" });
    await signIn();
    cleanup();
    at("/signin");
    mount(signInApi());
    await screen.findByRole("button", { name: "登录" });
    await signIn();
    expect(place()).toBe("/");
  });

  it.each([
    ["another site", { path: "//evil.example/a/00000000-0000-4000-8000-0000000000b6", at: Date.now() }],
    ["a page that is not a share link", { path: "/settings/providers", at: Date.now() }],
    ["a link kept more than an hour ago", { path: LINK, at: Date.now() - 61 * 60 * 1000 }],
    ["a share link with a slash after it", { path: `${LINK}/`, at: Date.now() }],
    ["a share link with more after it", { path: `${LINK}/x`, at: Date.now() }],
    ["not what this page writes", "/a/00000000-0000-4000-8000-0000000000b6"],
  ])("what is kept is checked when it is read: %s is not followed", async (_label, stored) => {
    localStorage.setItem(RETURN_KEY, typeof stored === "string" ? stored : JSON.stringify(stored));
    at("/signin");
    mount(signInApi());
    await screen.findByRole("button", { name: "登录" });
    await signIn();
    expect(place()).toBe("/");
  });

  it("a sign-out keeps nothing of it", async () => {
    at(LINK);
    mount(fakeApi(), () => <SignOutProbe />);
    fireEvent.click(await screen.findByText("probe-sign-out"));
    await screen.findByRole("button", { name: "登录" });
    expect(localStorage.getItem(RETURN_KEY)).toBeNull();
    expect(takeReturn()).toBeNull();
  });

  function SignOutProbe() {
    const session = useSession();
    return <button type="button" onClick={() => session.signOut()}>probe-sign-out</button>;
  }
});
