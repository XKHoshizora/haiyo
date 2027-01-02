// What a person does in the app, by the names they see on screen (roles, labels, texts).
import { expect } from "@playwright/test";

export const rail = (page) => page.getByRole("navigation", { name: "主导航" });

/**
 * One of the rail's sections: "消息", "通讯录", "Agent", "设置". An entry that carries a number is named with it (「消息，2 条未读」,
 * 「通讯录，1 条待处理」), so the name is matched as the section's, then nothing or that number.
 */
export async function goTo(page, section) {
  await rail(page).getByRole("button", { name: new RegExp(`^${section}(?:，|$)`) }).click();
}

/** On a phone one pane shows: from an open conversation the list is behind 「返回列表」 (in-app, no reload). */
export async function toList(page) {
  const up = page.getByRole("button", { name: "返回列表" });
  if (await up.isVisible().catch(() => false)) await up.click();
}

/** A row of the conversation list (or of the contacts list) whose name is exactly `title`. */
export const listRow = (page, title) => page.getByRole("button").filter({ has: page.getByText(title, { exact: true }) });

/** The open conversation titled `title`. */
export const chatPane = (page, title) => page.getByRole("region", { name: title, exact: true });

export const messageList = (chat) => chat.getByTestId("message-list");

/**
 * The messages of an open conversation whose text contains `text` — or whose picture is called `text` (a stored picture
 * shows the picture alone; its file name is the picture's accessible name, `alt`).
 */
export const messagesWith = (chat, text) => {
  const items = messageList(chat).getByRole("listitem");
  return items.filter({ hasText: withTags(text) }).or(items.filter({ has: chat.page().locator(`img[alt=${JSON.stringify(text)}]`) }));
};

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * `text` as it reads in a message whose mentions are drawn as tags. A typed `@name` or `@handle` that was stored as a
 * mention shows as a tag with the principal's current display name (`@Name`) and, for screen readers, the hidden words
 * 「提到 Name」 right after it; so each `@word` in `text` matches either itself (plain text) or such a tag. Any tag is
 * accepted there: the handle typed is not in the page. A text without `@` is matched as it is.
 */
export function withTags(text) {
  if (typeof text !== "string" || !text.includes("@")) return text;
  const parts = text.split(/(@[^\s，。,:：;；!?！？、]+)/);
  const tag = String.raw`@[^\s@]+?提到 [^\s@]+`;
  return new RegExp(parts.map((part, i) => (i % 2 === 1 ? `(?:${escapeRegExp(part)}|${tag})` : escapeRegExp(part))).join(""));
}

export const composer = (chat) => chat.getByRole("textbox", { name: "消息内容" });

/** Opens the conversation `title` from the list; resolves with its pane. */
export async function openChat(page, title) {
  await goTo(page, "消息");
  await listRow(page, title).first().click();
  const chat = chatPane(page, title);
  await expect(chat).toBeVisible();
  return chat;
}

/** Types and sends `text` in the open conversation `title`; resolves once the service stored it (it has a seq). */
export async function sendText(page, title, text) {
  const chat = chatPane(page, title);
  const box = composer(chat);
  await box.fill(text);
  // The same walk runs on a desktop and on a phone. Where the box offers a line break on Return, send by the
  // button, as the person must. The phone's Return itself is exercised in mobile.spec.mjs.
  if ((await box.getAttribute("enterkeyhint")) === "enter") await chat.getByRole("button", { name: "发送", exact: true }).click();
  else await box.press("Enter");
  await expectStored(chat, text);
}

/** Exactly one message containing `text`, stored at the service (`data-msg` is `m<seq>`, not a pending entry). */
export async function expectStored(chat, text) {
  const item = messagesWith(chat, text);
  await expect(item).toHaveCount(1);
  await expect(item).toHaveAttribute("data-msg", /^m\d+$/);
}

/** Exactly one message containing `text` is shown in `chat`. */
export async function expectOnce(chat, text) {
  await expect(messagesWith(chat, text)).toHaveCount(1);
}

/** 消息 → 新建 → 发起群聊 with `title` and the friends named; resolves with the new group's pane (it opens). */
export async function createGroupUi(page, title, memberNames) {
  await goTo(page, "消息");
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("button", { name: "发起群聊" }).click();
  const dialog = page.getByRole("dialog", { name: "发起群聊" });
  for (const name of memberNames) await dialog.getByRole("checkbox", { name }).check();
  await dialog.getByLabel("群名称").fill(title);
  await dialog.getByRole("button", { name: "发起群聊" }).click();
  await expect(dialog).toBeHidden();
  const chat = chatPane(page, title);
  await expect(chat).toBeVisible();
  return chat;
}

/**
 * Presses `opener` (a button that opens the file picker of an avatar: 更换头像, 选择头像), picks `file` ({name, mimeType,
 * buffer}) and resolves with the 调整头像 dialog that opens. Nothing is saved yet. `saveName` is what the dialog's own
 * button says: 保存 where it stores the avatar at once, 确定 on a page where nothing can be stored yet.
 */
export async function pickAvatarUi(page, opener, file, saveName = "保存") {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: opener, exact: true }).click();
  await (await chooser).setFiles(file);
  const dialog = page.getByRole("dialog", { name: "调整头像" });
  await expect(dialog).toBeVisible();
  // The picture is decoded and painted: the controls are on.
  await expect(dialog.getByRole("button", { name: saveName, exact: true })).toBeEnabled();
  return dialog;
}

/** 保存 (`saveName`: 确定 where nothing can be stored yet) in the 调整头像 dialog; resolves once it is closed (the service took the picture). */
export async function saveAvatarDialog(dialog, saveName = "保存") {
  await dialog.getByRole("button", { name: saveName, exact: true }).click();
  await expect(dialog).toBeHidden();
}

/** The staged-attachments chip list above the composer (`待发送的附件，共 N 个`). */
export const stagedList = (chat) => chat.getByRole("list", { name: /^待发送的附件，共 \d+ 个$/ });

/** The staged-attachment chips in the open conversation's composer, in order. */
export const stagedChips = (chat) => chat.locator(".staging-chips > .staging-chip");

/** Picks `files` (one file or an array) in the open conversation's picker so they stage as chips, without clicking 发送. */
export async function stageFiles(page, title, files, picker = "选择文件") {
  const chat = chatPane(page, title);
  await chat.getByLabel(picker).setInputFiles(files);
}

/** Waits until the open conversation holds `count` staged chips and every one of them has finished uploading (`已上传`). */
export async function waitStagedDone(chat, count) {
  await expect(chat.locator(".staging-chips > .staging-chip.done")).toHaveCount(count);
}

/**
 * Picks `file` in the open conversation's image or file picker and sends it; resolves once sent. Since albums' step 1 (design
 * 2026-12-01 §5) a picked file is STAGED as a chip and goes with 发送, which is enabled once its upload is done (the click waits for that).
 */
export async function sendFile(page, title, file, picker = "选择文件") {
  const chat = chatPane(page, title);
  await chat.getByLabel(picker).setInputFiles(file);
  await chat.getByRole("button", { name: "发送", exact: true }).click();
  await expectStored(chat, file.name);
}

/** 群资料 of the open group `title`: beside its chat, over it in a narrow window. */
export async function openGroupProfile(page, title) {
  await chatPane(page, title).getByRole("button", { name: "群资料" }).click();
  const profile = page.getByRole("region", { name: "群资料" });
  await expect(profile).toBeVisible();
  return profile;
}

export async function closeGroupProfile(page, title, profile) {
  await profile.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(profile).toBeHidden();
  await expect(chatPane(page, title)).toBeVisible();
}

/** 群资料 → 添加成员 → the friend named `name`. */
export async function addMemberUi(page, title, name) {
  const profile = await openGroupProfile(page, title);
  await profile.getByRole("button", { name: "添加成员" }).click();
  const dialog = page.getByRole("dialog", { name: "添加成员" });
  await dialog.getByRole("listitem").filter({ hasText: name }).getByRole("button", { name: "添加", exact: true }).click();
  // (The row leaves the dialog as soon as the group's new member list arrives.)
  await expect(page.getByRole("status").filter({ hasText: `已添加${name}` })).toBeVisible();
  await dialog.getByRole("button", { name: "完成" }).click();
  await closeGroupProfile(page, title, profile);
}

/** The face on an open 群资料 whose name is exactly `name`. */
export const memberFace = (profile, name) => profile.locator(".member-grid li").filter({ has: profile.page().getByText(name, { exact: true }) });

/** 群资料 → 查看全部: the dialog that lists everybody in the group. */
export async function openEverybody(page, profile) {
  await profile.getByRole("button", { name: /^查看全部/ }).click();
  const list = page.getByRole("dialog", { name: /^群成员/ });
  await expect(list).toBeVisible();
  return list;
}

/** 群资料 → 移出 → the member named `name`: the question about them (the creator only). The list stays open under it, for the next one. */
export async function askToTakeOut(page, profile, name) {
  const list = page.getByRole("dialog", { name: "移出成员" });
  if (!(await list.isVisible())) await profile.getByRole("button", { name: "移出成员" }).click();
  await list.getByRole("button", { name: `移出${name}`, exact: true }).click();
  return page.getByRole("dialog", { name: `移出${name}` });
}
export const closeTakeOut = (page) => page.getByRole("dialog", { name: "移出成员" }).getByRole("button", { name: "完成" }).click();

/** 群资料 → 移出 → the member named `name` → 确认移出 (the creator only). */
export async function removeMemberUi(page, title, name) {
  const profile = await openGroupProfile(page, title);
  await (await askToTakeOut(page, profile, name)).getByRole("button", { name: "确认移出" }).click();
  await expect(page.getByRole("status").filter({ hasText: `已将${name}移出群聊` })).toBeVisible();
  await closeTakeOut(page);
  await closeGroupProfile(page, title, profile);
}

/** Types `term` into the list's search box (contacts, conversations and, below them, 聊天记录). */
export async function searchEverywhere(page, term) {
  await goTo(page, "消息");
  await page.getByRole("searchbox", { name: "搜索联系人、群聊、聊天记录" }).fill(term);
}

/** A search hit (global, or in-chat with `scope` the chat) whose highlighted match is exactly `term`. */
export const hitFor = (page, term, scope = page) => scope.getByRole("button").filter({ has: page.getByText(term, { exact: true }) });

/** The scroll position of the open conversation's message list. */
export function scrollState(chat) {
  return messageList(chat).evaluate((list) => ({ top: list.scrollTop, fromBottom: list.scrollHeight - list.scrollTop - list.clientHeight }));
}

/** Contacts → the person's card. */
export async function openContact(page, name) {
  await goTo(page, "通讯录");
  await listRow(page, name).first().click();
  await expect(page.getByRole("region", { name: "联系人卡片" })).toBeVisible();
}

/** Settings → my profile → 退出登录, and once more in the dialog that asks; resolves on the sign-in screen. */
export async function signOutUi(page) {
  await goTo(page, "设置");
  await page.getByRole("button", { name: "退出登录" }).click();
  await page.getByRole("dialog", { name: "退出登录？" }).getByRole("button", { name: "退出登录" }).click();
  await expect(page.getByRole("heading", { name: "登录 Haiyo" })).toBeVisible();
}

/** The sign-in screen, filled and submitted. */
export async function signInUi(page, { email, password }) {
  await page.getByLabel("邮箱", { exact: true }).fill(email);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
}

// --- Agents ----------------------------------------------------------------------------------------------------------

/** The site models as the Agent form's model picker lists them (system.mjs `siteModels`). */
export const FREE_MODEL = "演示快速模型 · 免费";
export const PAID_MODEL = "演示高级模型 · 需余额";

/**
 * Picks a model in a form's model picker (src/pages/ModelSelect.jsx: the owner's selector): its 模型 button opens a menu (a rail of tabs, one per
 * where the models come from, a search over all of them); the model is found by its search and chosen by its row's name — `label` as the
 * Agent form names it (“演示快速模型 · 免费”) names the row 演示快速模型.
 */
export async function chooseModelUi(page, form, label) {
  await form.getByLabel("模型", { exact: true }).first().click();
  const name = label.split(" · ")[0];
  const menu = page.locator('.ams-popup[id$="-main"]');
  await menu.getByRole("combobox", { name: "搜索模型" }).fill(name);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await menu.getByRole("option").filter({ has: page.locator(".ams-name", { hasText: new RegExp(`^${escaped}$`) }) }).first().click();
}

/**
 * Picks an option of a form's plain choice (src/ui/Select.jsx, where a native <select> was): its button, labelled `label`,
 * opens a list of that name (outside the form, at the page's end); the option whose text is `option` is chosen.
 */
export async function chooseOptionUi(page, form, label, option) {
  await form.getByLabel(label, { exact: true }).click();
  await page.getByRole("listbox", { name: label, exact: true }).getByRole("option", { name: option, exact: true }).click();
}

/**
 * Opens one of the Agent form's setting cards (回复方式, 群聊, 能力, 记忆) when it is closed: on a phone (a window of 860px or less) they
 * start closed behind their heading's button; anywhere wider they have no button and are always open (then this does nothing).
 */
export async function openSettingsCard(form, title) {
  const toggle = form.locator(".form-card-head").getByRole("button", { name: title, exact: true });
  if ((await toggle.count()) > 0 && (await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
}

/**
 * Waits until a new Agent's greeting — its create answer's `greeting` run: with no persona the set-up's start, with one a hello in its
 * persona's voice (owner, 2026-12-04) — has ended, posted or ended quietly. So what a spec scripts next is never taken for it (a
 * greeting still running when its owner writes reads that message, and the stub then answers it with the spec's step), and what a spec
 * counts and charges afterwards is known. `request`: an API context of its owner's; `created`: the create answer.
 */
export async function greetingSettled(request, created) {
  if (!created.greeting) return;
  await expect
    .poll(
      async () => {
        const { run } = await (await request.get(`/api/conversations/${created.conversationId}/run`)).json();
        return run === null || run.id !== created.greeting.id || !["queued", "running"].includes(run.status);
      },
      { message: "the new Agent's greeting ended", timeout: 30_000 },
    )
    .toBe(true);
}

/**
 * Agent → 创建 Agent → the form (名称, the model picked by its label, optionally 简介, 擅长领域, 思考程度, 人设) →
 * 创建 Agent. `onFilled(form)` runs just before that click. Resolves with the Agent's conversation, which opens by itself, once its
 * greeting has ended (`greetingSettled`).
 */
export async function createAgentUi(page, { name, model = FREE_MODEL, intro, field, reasoning, persona, onFilled }) {
  await goTo(page, "Agent");
  await page.getByRole("button", { name: "创建 Agent", exact: true }).click();
  const form = page.getByRole("region", { name: "创建 Agent" });
  await form.getByLabel("名称", { exact: true }).fill(name);
  if (intro) await form.getByLabel("简介", { exact: true }).fill(intro);
  if (field) await form.getByLabel("擅长领域", { exact: true }).fill(field);
  await chooseModelUi(page, form, model);
  if (reasoning) {
    await openSettingsCard(form, "回复方式");
    await chooseOptionUi(page, form, "思考程度", reasoning);
  }
  if (persona) await form.getByLabel("人设", { exact: true }).fill(persona);
  if (onFilled) await onFilled(form);
  const answered = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/agents");
  await form.getByRole("button", { name: "创建 Agent", exact: true }).click();
  const answer = await answered;
  const chat = chatPane(page, name);
  await expect(chat).toBeVisible();
  if (answer.status() === 201) await greetingSettled(page.request, await answer.json());
  return chat;
}

/** Agent → the Agent named `name`: its 管理 page. */
export async function openAgentDetail(page, name) {
  await goTo(page, "Agent");
  await page.getByRole("button").filter({ has: page.getByText(name, { exact: true }) }).first().click();
  const detail = page.getByRole("region", { name: "Agent 管理" });
  await expect(detail.getByRole("heading", { name })).toBeVisible();
  return detail;
}

/** The reply being written in an Agent's conversation (none when no reply is under way). */
export const streamingBubble = (chat) => messageList(chat).locator("li.streaming");

/** The failed reply's status line at the end of an Agent's conversation. */
export const runStatusLine = (chat) => messageList(chat).locator("li.run-status");

/** The messages from the Agent (the stored ones) whose text contains `text`. */
export const agentMessagesWith = (chat, text) => messageList(chat).locator("li.msg.theirs:not(.streaming)").filter({ hasText: withTags(text) });

/** The open Agent conversation's 会话资料 → 开始新话题 → confirm; the panel goes with the question. */
export async function newTopicUi(page, chat) {
  await chat.getByRole("button", { name: "会话资料" }).click();
  await page.locator(".side-col").getByRole("button", { name: "开始新话题" }).click();
  const dialog = page.getByRole("dialog", { name: "开始新话题" });
  await dialog.getByRole("button", { name: "开始新话题" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".side-col")).toHaveCount(0);
}
