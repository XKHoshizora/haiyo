// The dark theme for the owner to judge: the app's main screens, each in the light theme and in the dark one (the system's setting,
// followed by default: `colorScheme`), at 390×844 and 1280×800 — the chat list, a conversation with an Agent (a code block, a table, a
// picture, the failed card of a picture not drawn, a web-sources line opened), a group chat (a mention), an errand card, a dialog, the
// Agent form, the memory page, the usage page, the settings (外观 in them), the sign-in screen and a legal page. Taken only when
// DARK_SHOTS names a folder (nothing is written otherwise, and never outside it): `<screen>-<size>-<light|dark>.png`. On the way it
// checks the theme for real, under the page's real Content-Security-Policy: the ground and the class each theme gives the page, the
// browser's theme-color, and 外观 › 深色 kept across a reload on a light system. Seeded people and Agents only (generated names, fake keys).
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test, expect } from "./support/fixtures.mjs";
import { befriend, grantPoints, sendApi } from "./support/accounts.mjs";
import { agentMessagesWith, chatPane, messageList, openChat, sendFile, sendText } from "./support/app.mjs";
import { canControlService, restartService } from "./support/control.mjs";
import { addWebSources, settleNames } from "./support/db.mjs";
import { E2E_DATABASE, SERVICE_DIR, e2eDatabaseUrl } from "./support/env.mjs";
import { png } from "./support/files.mjs";
import { judgeStub } from "./support/judge-stub.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { addApi, agentApi, groupApi } from "./support/tools.mjs";

const SHOTS = (process.env.DARK_SHOTS ?? "").trim();
const SIZES = { "390x844": { width: 390, height: 844 }, "1280x800": { width: 1280, height: 800 } };
/** The page's ground and text in each theme (styles.css `--page-bg`, `--ink`). */
const GROUND = { light: "rgb(241, 239, 253)", dark: "rgb(18, 16, 32)" };
/** A scripted step's usage: one output token (the suite's day is 1 point; ann is given more besides). */
const SMALL = { usage: { input: 20, output: 1 } };

test.skip(SHOTS === "", "takes the dark theme's screens only when DARK_SHOTS names a folder");

test.beforeAll(async () => {
  if (!canControlService || SHOTS === "") return;
  // The errand card needs Agent social on (errands.spec.mjs does the same); the rest is as shipped.
  await restartService({ SOCIAL: JSON.stringify({ enabled: true }) });
  test.setTimeout(360_000);
  await judgeStub.quiet();
  await modelStub.quiet();
});
test.afterAll(async () => {
  if (canControlService && SHOTS !== "") await restartService({});
});
test.beforeEach(async () => {
  test.skip(!canControlService, "needs the local service, its model stub and its database");
  await modelStub.reset();
  await judgeStub.reset();
});

/** Marks Agent `agentId`'s reply `seq` in `conversationId` as a picture that was not drawn (its stored note): its failed card. */
async function pictureNotDrawn(conversationId, seq) {
  const pg = createRequire(path.join(SERVICE_DIR, "package.json"))("pg");
  const client = new pg.Client({ connectionString: e2eDatabaseUrl() });
  await client.connect();
  try {
    const { rows } = await client.query("select current_database() as name");
    if (rows[0].name !== E2E_DATABASE) throw new Error(`refusing to change database ${rows[0].name}`);
    const { rowCount } = await client.query(
      `update messages set body = body || '{"pictureNote": {"status": "not_made"}}'::jsonb where conversation_id = $1 and seq = $2`,
      [conversationId, seq],
    );
    if (rowCount !== 1) throw new Error("no such message");
  } finally {
    await client.end();
  }
}

/** `senderId`'s message in `conversationId` whose text holds `tag`, as `person` reads it. */
async function messageOf(person, conversationId, senderId, tag) {
  const res = await person.request.get(`/api/conversations/${conversationId}/messages`);
  expect(res.status()).toBe(200);
  const found = (await res.json()).messages.find((m) => m.senderId === senderId && (m.text ?? "").includes(tag));
  expect(found, `the message holding ${tag}`).toBeTruthy();
  return found;
}

/** The page in each theme, as it is now: `<name>-<size>-light.png`, then `-dark.png` (the system's setting, followed). */
async function pair(page, name, size) {
  mkdirSync(SHOTS, { recursive: true });
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    await expect.poll(() => page.evaluate(() => document.documentElement.className)).toContain(scheme);
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SHOTS, `${name}-${size}-${scheme}.png`), animations: "disabled", caret: "hide" });
  }
  await page.emulateMedia({ colorScheme: "light" });
}

/**
 * At each size: open `where` (an address, or a function of the size), wait for `ready`, run `before`, then take the pair — of a
 * conversation at its newest message, or with `show()` (a locator) scrolled to the top of its scroller instead.
 */
async function screen(page, name, where, ready, { before, show } = {}) {
  for (const [size, viewport] of Object.entries(SIZES)) {
    await page.setViewportSize(viewport);
    const address = typeof where === "function" ? where(size) : where;
    await page.goto(address);
    await ready(size);
    if (before) await before(size);
    if (show) await show().evaluate((el) => el.scrollIntoView({ block: "start" }));
    else {
      await page.evaluate(() => {
        for (const list of document.querySelectorAll('[data-testid="message-list"]')) list.scrollTop = list.scrollHeight;
      });
    }
    await pair(page, name, size);
  }
}

const REPLY = [
  "好的，给你排一下：",
  "",
  "```python",
  "def plan(days):",
  '    """三日行程"""',
  '    return [f"第{d}天" for d in range(1, days + 1)]  # 每天一站',
  "```",
  "",
  "| 城市 | 天数 | 备注 |",
  "| --- | --- | --- |",
  "| 杭州 | 2 | 西湖、龙井 |",
  "| 苏州 | 1 | 园林 |",
  "",
  "天气见这里的来源。",
].join("\n");

test("the screens, light and dark, at 390 and 1280", async ({ people }) => {
  test.setTimeout(600_000);

  // ── Someone signed out: the sign-in screen and a legal page; and the theme itself, checked once for real.
  const stranger = await people.stranger("visitor");
  await stranger.page.emulateMedia({ colorScheme: "dark" });
  await stranger.page.goto("/");
  await expect(stranger.page.getByRole("heading", { name: "登录 Haiyo" })).toBeVisible();
  const told = () =>
    stranger.page.evaluate(() => ({
      ground: getComputedStyle(document.body).backgroundColor,
      dark: document.documentElement.classList.contains("dark"),
      theme: document.documentElement.getAttribute("data-theme"),
      bar: document.querySelector('meta[name="theme-color"]').content,
    }));
  expect(await told()).toEqual({ ground: GROUND.dark, dark: true, theme: null, bar: "#121020" });
  await stranger.page.emulateMedia({ colorScheme: "light" });
  await expect.poll(told).toEqual({ ground: GROUND.light, dark: false, theme: null, bar: "#f1effd" });
  await screen(stranger.page, "sign-in", "/", () => expect(stranger.page.getByRole("heading", { name: "登录 Haiyo" })).toBeVisible());
  await screen(stranger.page, "legal", "/terms", () => expect(stranger.page.getByRole("heading", { level: 1 })).toBeVisible());

  // ── The people, their Agents, and what they said.
  const ann = await people.member("darkA", { displayName: "阿夏" });
  const bo = await people.member("darkB", { displayName: "小林" });
  const cy = await people.member("darkC", { displayName: "小周", open: false });
  await befriend(ann, bo);
  await befriend(ann, cy);
  await grantPoints(ann, "100");
  const x = await agentApi(ann, { name: "小记", intro: "帮你记事、排行程" });
  const y = await agentApi(bo, { name: "阿默" });

  // The conversation with 小记: a picture, the failed card of one not drawn, and a reply with a code block, a table and two web sources.
  await openChat(ann.page, "小记");
  await sendFile(ann.page, "小记", { name: "西湖.png", mimeType: "image/png", buffer: png(640, 420) }, "选择图片或视频");
  await expect(agentMessagesWith(chatPane(ann.page, "小记"), "好的，收到。")).toHaveCount(1);
  await modelStub.reply("我试着画了，这次创作失败。", SMALL);
  await sendText(ann.page, "小记", "画一张西湖的雪景");
  await expect(agentMessagesWith(chatPane(ann.page, "小记"), "这次创作失败")).toHaveCount(1);
  await pictureNotDrawn(x.conversationId, (await messageOf(ann, x.conversationId, x.id, "这次创作失败")).seq);
  await modelStub.reply(REPLY, SMALL);
  await sendText(ann.page, "小记", "帮我排三天杭州苏州的行程");
  await expect(agentMessagesWith(chatPane(ann.page, "小记"), "三日行程")).toHaveCount(1);
  const sources = [
    { n: 1, url: "https://weather.example.org/hz", title: "杭州本周天气" },
    { n: 2, url: "https://travel.example.com/sz", title: "苏州园林开放时间" },
  ];
  const reply = await messageOf(ann, x.conversationId, x.id, "三日行程");
  // (Its chip after 来源: where the text says it.)
  await addWebSources(x.conversationId, reply.seq, sources, [{ at: reply.text.indexOf("的来源") + 3, n: 2 }]);

  // The group: 阿夏, 小林, 小周 and 小记; a mention of 小林.
  const group = await groupApi(ann, [bo, cy], "周末小组");
  await addApi(ann, group.id, x.id);
  await sendApi(bo, group.id, "周六去爬山吗？");
  await sendApi(ann, group.id, "@小林 好呀，几点出发？", [{ id: bo.id, start: 0, length: 3 }]);
  await sendApi(bo, group.id, "八点，北山路见。");
  await sendApi(cy, group.id, "我带相机。");

  // 记忆宫殿: a few notes about 阿夏, one in the vault.
  for (const [text, vault] of [["喜欢爬山和拍照", false], ["周末一般早起", false], ["对花生过敏", true]]) {
    expect((await ann.request.post("/api/memory/notes", { data: { text, vault } })).status()).toBe(201);
  }

  // ── The screens of the signed-in app.
  const page = ann.page;
  await screen(page, "chat-list", "/", () => expect(page.getByRole("button").filter({ has: page.getByText("周末小组", { exact: true }) }).first()).toBeVisible());
  const agentChat = chatPane(page, "小记");
  await screen(
    page,
    "agent-chat",
    `/chat/${x.conversationId}`,
    async () => {
      await expect(agentChat.locator(".md-code").last()).toBeVisible();
      await expect(agentChat.locator(".md table").last()).toBeVisible();
      await expect(agentChat.locator(".attachment-image img").first()).toBeVisible();
    },
    {
      before: async () => {
        const toggle = agentChat.locator(".msg-lookups .sources-toggle").last();
        if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
        await expect(agentChat.locator("ol.web-sources li")).toHaveCount(2);
      },
    },
  );
  // The same conversation further up: my picture; then the failed card of the one not drawn, under what asked for it.
  await screen(page, "agent-pictures", `/chat/${x.conversationId}`, () => expect(agentChat.locator(".picture-wait").first()).toBeVisible(), {
    show: () => messageList(agentChat).locator("li").filter({ has: page.locator('img[alt="西湖.png"]') }).first(),
  });
  await screen(page, "agent-failed", `/chat/${x.conversationId}`, () => expect(agentChat.locator(".picture-wait").first()).toBeVisible(), {
    show: () => messageList(agentChat).locator("li").filter({ hasText: "画一张西湖的雪景" }).first(),
  });
  await screen(page, "group-chat", `/chat/${group.id}`, () => expect(messageList(chatPane(page, "周末小组"))).toContainText("我带相机"));
  // A dialog over the conversation (its scrim): 会话资料 › 开始新话题.
  // (The panel may still be open from the other size: it is opened only when it is not.)
  await screen(page, "dialog", `/chat/${x.conversationId}`, async () => {
    const details = agentChat.getByRole("button", { name: "会话资料" });
    if ((await details.getAttribute("aria-pressed")) !== "true") await details.click();
    await page.getByRole("button", { name: "开始新话题" }).click();
    await expect(page.getByRole("dialog", { name: "开始新话题" })).toBeVisible();
  });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "开始新话题" })).toBeHidden();
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await screen(page, "agent-form", `/agents/${x.id}/edit`, () => expect(page.getByRole("region", { name: "编辑 Agent" })).toBeVisible());
  // (Its notes and the vault, under the settings at the top.)
  await screen(page, "memory", "/settings/memory", () => expect(page.getByText("喜欢爬山和拍照")).toBeVisible(), { show: () => page.locator(".memory-room").first() });
  await screen(page, "usage", "/settings/usage", () => expect(page.getByRole("heading", { name: "用量与余额" })).toBeVisible());
  await screen(
    page,
    "settings",
    (size) => (size === "390x844" ? "/settings" : "/settings/profile"),
    () => expect(page.getByRole("radiogroup", { name: "外观" })).toBeVisible(),
    { before: () => page.getByRole("radiogroup", { name: "外观" }).scrollIntoViewIfNeeded() },
  );

  // 外观 › 深色 on a light system: the dark theme, kept by this browser across a reload (applied before the app: public/theme.js).
  await page.setViewportSize(SIZES["1280x800"]);
  await page.goto("/settings/profile");
  await page.getByRole("radio", { name: "深色" }).check();
  await page.reload();
  await expect(page.getByRole("radiogroup", { name: "外观" })).toBeVisible();
  expect(await page.evaluate(() => [document.documentElement.getAttribute("data-theme"), getComputedStyle(document.body).backgroundColor])).toEqual(["dark", GROUND.dark]);
  await page.getByRole("radio", { name: "跟随系统" }).check();
  expect(await page.evaluate(() => document.documentElement.getAttribute("data-theme"))).toBeNull();

  // ── The errand card (errands.spec.mjs's first run, up to the card held with its countdown): taken while it is held.
  expect((await bo.request.put(`/api/agents/${y.id}/contact-policy`, { data: { policy: "contacts", picked: false, picks: [] } })).status()).toBe(200);
  const added = await ann.request.post("/api/agent-contacts", { data: { agentId: y.id } });
  expect(added.status()).toBe(201);
  const social = (await added.json()).conversationId;
  await sendApi(ann, social, "你好");
  await expect
    .poll(
      async () => ((await (await ann.request.get(`/api/conversations/${social}/messages`)).json()).messages ?? []).some((m) => m.senderId === y.id && m.kind === "text"),
      { message: "Y's reply to 你好", timeout: 30_000 },
    )
    .toBe(true);
  await modelStub.quiet(4_000);
  expect(await settleNames([ann.id, bo.id, x.id, y.id])).toBe(4);
  await modelStub.callTools([{ name: "ask_agent", input: {} }], SMALL);
  await modelStub.reply("好，我去跟阿默说。", SMALL);
  await modelStub.reply("阿默你好, 我主人对花生过敏. 麻烦转告小林, 买食物的时候留意一下.", SMALL);
  await page.setViewportSize(SIZES["1280x800"]);
  await page.goto(`/chat/${x.conversationId}`);
  await sendText(page, "小记", "让阿默告诉小林我对什么过敏，买食物的时候要注意一下");
  const card = messageList(agentChat).locator(".errand-card").last();
  await expect(card).toContainText("对花生过敏", { timeout: 30_000 });
  for (const [size, viewport] of Object.entries(SIZES)) {
    await page.setViewportSize(viewport);
    await card.scrollIntoViewIfNeeded();
    await pair(page, "errand", size);
  }
});
