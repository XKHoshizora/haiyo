// An Agent's look (形象, design docs/design/2026-12-07-agent-look.md; tasks L4, L5) in a real browser against the real service: the owner
// gives an Agent a picture (a large one is made smaller in the browser before it goes: a WebP of at most 2048 on its long side), writes its
// description by hand (this site has no model that sees pictures, so the box says so and offers no 看图重写), saves it with the form, sees it
// on the 资料 tab, replaces it and takes it away; another person who talks with the Agent opens it from the chat header in the one-picture
// viewer and from its card, reports it, and has the viewer close when the owner takes it away; a person who shares only a group with the
// Agent opens it from the group's member row and reports it, with the site's social switch on (the Agent not findable by them) and off.
// The reports are the service's own (`POST /api/agents/:id/look/report`): what the page sends is checked, and what the service stored.
//
// The screens for the product owner (docs/acceptance/look/, 390×844 and 1280×860) are taken with E2E_SHOTS=1. "Being written" needs the
// writer at work, which this site cannot have (no vision model): that one screen is drawn from the service's own answer with the look's
// job set to `running` on its way to the page (the only answer changed, and only for that screen).
import { mkdirSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { test, expect } from "./support/fixtures.mjs";
import { befriend, createGroupApi, uniq } from "./support/accounts.mjs";
import { chatPane, goTo, listRow, openAgentDetail } from "./support/app.mjs";
import { canControlService, restartService } from "./support/control.mjs";
import { lookReportsOf } from "./support/db.mjs";
import { WEB_DIR } from "./support/env.mjs";
import { addApi, agentApi } from "./support/tools.mjs";

const SHOTS = process.env.E2E_SHOTS === "1";
const SHOT_DIR = path.resolve(WEB_DIR, "..", "..", "docs", "acceptance", "look");
const SHOT_SIZES = [
  ["1280", { width: 1280, height: 860 }],
  ["390", { width: 390, height: 844 }],
];

/** `<name>-1280.png` and `<name>-390.png` of the page as it is, `show()` (a locator) centred in each; only with E2E_SHOTS=1. */
async function shot(page, name, show) {
  if (!SHOTS) return;
  mkdirSync(SHOT_DIR, { recursive: true });
  const before = page.viewportSize();
  try {
    for (const [label, size] of SHOT_SIZES) {
      await page.setViewportSize(size);
      const target = show?.();
      if (target) await target.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(SHOT_DIR, `${name}-${label}.png`), animations: "disabled", caret: "hide" });
    }
  } finally {
    if (before) await page.setViewportSize(before);
  }
}

// ───────── a picture of a character (generated here: nobody's likeness), as a PNG of `width` × `height`

function crc32(buf) {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
/** A half-length figure on a soft background: hair, face, eyes, a scarf and a coat in the colours given. */
function figure(width, height, { coat = [86, 72, 196], scarf = [214, 64, 69], hair = [44, 36, 58] } = {}) {
  const row = width * 3 + 1;
  const raw = Buffer.alloc(row * height);
  const s = Math.min(width, height);
  const cx = width / 2;
  const headY = height * 0.36;
  const headR = s * 0.17;
  const skin = [250, 224, 204];
  const top = [238, 234, 255];
  const bottom = [255, 241, 230];
  for (let y = 0; y < height; y += 1) {
    const back = mix(top, bottom, y / height);
    for (let x = 0; x < width; x += 1) {
      let c = back;
      const dx = x - cx;
      const dy = y - headY;
      const d = Math.hypot(dx, dy);
      const shoulders = headY + headR * 1.05;
      const half = s * (0.2 + 0.2 * Math.min(1, Math.max(0, (y - shoulders) / (height - shoulders))));
      if (y > shoulders && Math.abs(dx) < half) c = coat;
      if (y > shoulders - headR * 0.05 && y < shoulders + headR * 0.32 && Math.abs(dx) < s * 0.21) c = scarf;
      if (d < headR * 1.12 && dy < headR * 0.2) c = hair;
      if (d < headR) c = skin;
      if (d < headR * 1.05 && dy < -headR * 0.35) c = hair;
      const eye = Math.min(Math.hypot(dx - headR * 0.38, dy + headR * 0.02), Math.hypot(dx + headR * 0.38, dy + headR * 0.02));
      if (eye < headR * 0.11) c = hair;
      if (Math.abs(Math.hypot(dx, dy - headR * 0.18) - headR * 0.34) < headR * 0.035 && dy > headR * 0.28 && d < headR) c = scarf;
      const at = y * row + 1 + x * 3;
      raw[at] = c[0];
      raw[at + 1] = c[1];
      raw[at + 2] = c[2];
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const LOOK_HINT = (name) => `半身或全身的图都可以，不用裁剪。别人在${name}的资料里也看得到这张图，请用你有权使用的图片。`;
const NO_MODEL = "现在没有能看图的模型，自己写几句吧。";
const toast = (page) => page.locator(".toast");
/** The look's PUT of `agentId`, as the page sends it. */
const lookPut = (page, agentId) => page.waitForRequest((r) => r.method() === "PUT" && new URL(r.url()).pathname === `/api/agents/${agentId}/look`);

test.beforeAll(async () => {
  // The viewer's side meets the Agent in a social conversation and on its card: the site's Agent social switch on for this spec.
  if (canControlService) await restartService({ SOCIAL: JSON.stringify({ enabled: true }) });
});
test.afterAll(async () => {
  if (canControlService) await restartService({});
});

test("the owner gives an Agent a look: picked, made smaller, uploaded with its progress; its description written by hand and saved; on the 资料 tab; replaced; taken away", async ({ people }) => {
  test.skip(!canControlService, "the look's files and the service's own state are checked on the local suite");
  test.setTimeout(240_000);
  const ann = await people.member("Ann");
  const agent = await agentApi(ann, { name: `小林${uniq(3)}`, intro: "陪你聊天，也帮你记事。" });
  const page = ann.page;
  await page.reload();
  let detail = await openAgentDetail(page, agent.name);
  // Without a look the 资料 tab is as it was.
  await expect(detail.getByRole("button", { name: `查看${agent.name}的形象` })).toHaveCount(0);

  await detail.getByRole("button", { name: "编辑" }).click();
  const form = page.getByRole("region", { name: "编辑 Agent" });
  const field = form.locator(".field").filter({ has: page.getByText("形象", { exact: true }) });
  await expect(field.getByRole("button", { name: "上传形象" })).toBeVisible();
  await expect(field.getByText(LOOK_HINT(agent.name))).toBeVisible();
  await expect(form.getByLabel(`${agent.name}长什么样`)).toHaveCount(0);
  await shot(page, "1-form-look-empty", () => field);

  // A 2400 × 3000 picture: made smaller in the browser (a WebP), sent at once, 形象已更新.
  const sent = lookPut(page, agent.id);
  await field.getByLabel("选择形象图片").setInputFiles({ name: "look.png", mimeType: "image/png", buffer: figure(2400, 3000) });
  const put = await sent;
  expect(put.headers()["content-type"]).toBe("image/webp");
  await expect(toast(page)).toHaveText("形象已更新");
  const thumb = field.getByRole("button", { name: `查看${agent.name}的形象` });
  await expect(thumb.locator("img")).toHaveAttribute("src", `/api/agents/${agent.id}/look/card?rev=1`);
  await expect.poll(() => thumb.locator("img").evaluate((img) => img.naturalWidth)).toBeGreaterThan(0);
  // The service keeps only its own re-encode: the card is at most 768 on its long side.
  expect(await thumb.locator("img").evaluate((img) => Math.max(img.naturalWidth, img.naturalHeight))).toBeLessThanOrEqual(768);
  await expect(field.getByRole("button", { name: "更换形象" })).toBeVisible();
  await expect(field.getByRole("button", { name: "移除形象" })).toBeVisible();

  // No model sees pictures on this site: the box says so, and 看图重写 is not offered. The owner writes it.
  const box = form.getByLabel(`${agent.name}长什么样`);
  await expect(box).toBeEditable();
  await expect(form.getByText(NO_MODEL)).toBeVisible();
  await expect(form.getByRole("button", { name: "看图重写" })).toHaveCount(0);
  await shot(page, "2-form-look-picture", () => field);

  // (The screen of the writer at work: the service's own answer with the look's job `running`, for this screen only.)
  if (SHOTS) {
    const writing = /\/api\/agents(\/[0-9a-f-]{36})?$/;
    await page.route(writing, async (route) => {
      const res = await route.fetch();
      const json = await res.json();
      const set = (a) => (a?.id === agent.id && a.look ? { ...a, look: { ...a.look, job: "running", description: "", source: null } } : a);
      await route.fulfill({ response: res, json: Array.isArray(json?.agents) ? { ...json, agents: json.agents.map(set) } : set(json) });
    });
    await page.reload();
    await page.getByRole("region", { name: "编辑 Agent" }).getByLabel(`${agent.name}长什么样`).waitFor();
    const writingBox = page.getByRole("region", { name: "编辑 Agent" }).getByLabel(`${agent.name}长什么样`);
    await expect(writingBox).toHaveAttribute("placeholder", "正在看图写描述…");
    await expect(writingBox).toHaveAttribute("readonly", "");
    await shot(page, "3-form-description-writing", () => writingBox);
    await page.unroute(writing);
    await page.reload();
    await page.getByRole("region", { name: "编辑 Agent" }).getByLabel(`${agent.name}长什么样`).waitFor();
  }

  const text = "二次元风格的半身像：黑色短发，圆眼睛，红色围巾，紫色外套，微笑着看向前方。";
  await page.getByRole("region", { name: "编辑 Agent" }).getByLabel(`${agent.name}长什么样`).fill(text);
  const saved = page.waitForResponse((r) => r.request().method() === "PATCH" && new URL(r.url()).pathname === `/api/agents/${agent.id}`);
  await page.getByRole("region", { name: "编辑 Agent" }).getByRole("button", { name: "保存" }).click();
  expect(JSON.parse((await saved).request().postData())).toEqual({ lookDescription: text, lookRevision: 1 });
  expect((await saved).status()).toBe(200);
  const stored = (await (await ann.request.get(`/api/agents/${agent.id}`)).json()).look;
  expect(stored).toMatchObject({ revision: 1, state: "shown", description: text, source: "owner" });

  // The 资料 tab: the picture beside the intro, opening the large one (no 举报 for its owner).
  detail = page.getByRole("region", { name: "Agent 管理" });
  const profilePicture = detail.getByRole("button", { name: `查看${agent.name}的形象` });
  await expect(profilePicture.locator("img")).toHaveAttribute("src", `/api/agents/${agent.id}/look/card?rev=1`);
  await expect(detail.locator(".look-beside .lead")).toHaveText("陪你聊天，也帮你记事。");
  await shot(page, "5-profile-tab", () => profilePicture);
  await profilePicture.click();
  const viewer = page.locator(".viewer");
  await expect(viewer.locator(".viewer-img")).toHaveAttribute("src", `/api/agents/${agent.id}/look/full?rev=1`);
  await expect.poll(() => viewer.locator(".viewer-img").evaluate((img) => img.naturalWidth)).toBeGreaterThan(768);
  await expect(viewer.getByRole("button", { name: "举报这张形象" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);

  // The description written, as the form shows it again.
  await detail.getByRole("button", { name: "编辑" }).click();
  const again = page.getByRole("region", { name: "编辑 Agent" });
  await expect(again.getByLabel(`${agent.name}长什么样`)).toHaveValue(text);
  await shot(page, "4-form-description-written", () => again.getByLabel(`${agent.name}长什么样`));

  // Replaced: revision 2, its description cleared (it was about the old picture); the old files are gone.
  const replaced = lookPut(page, agent.id);
  await again.getByLabel("选择形象图片").setInputFiles({ name: "look2.png", mimeType: "image/png", buffer: figure(600, 800, { coat: [32, 120, 92], scarf: [240, 180, 40] }) });
  await replaced;
  await expect(again.getByRole("button", { name: `查看${agent.name}的形象` }).locator("img")).toHaveAttribute("src", `/api/agents/${agent.id}/look/card?rev=2`);
  await expect(again.getByLabel(`${agent.name}长什么样`)).toHaveValue("");
  expect((await ann.request.get(`/api/agents/${agent.id}/look/card?rev=1`)).status()).toBe(404);

  // Taken away at once: 形象已移除, the field is empty again, the files answer 404.
  await again.getByRole("button", { name: "移除形象" }).click();
  await expect(toast(page)).toHaveText("形象已移除");
  await expect(again.getByRole("button", { name: "上传形象" })).toBeVisible();
  await expect(again.getByLabel(`${agent.name}长什么样`)).toHaveCount(0);
  expect((await ann.request.get(`/api/agents/${agent.id}/look/card?rev=2`)).status()).toBe(404);
  expect((await (await ann.request.get(`/api/agents/${agent.id}`)).json()).look).toBeNull();
});

test("another person opens the look from the chat header and from its card, reports it (the revision shown), and the viewer closes when the owner takes it away", async ({ people }) => {
  test.skip(!canControlService, "needs the Agent social switch on, which only the local suite sets");
  test.setTimeout(240_000);
  const ann = await people.member("Ann", { open: false });
  const bo = await people.member("Bo");
  const agent = await agentApi(ann, { name: `阿林${uniq(3)}`, intro: "喜欢旅行" });
  const up = await ann.request.put(`/api/agents/${agent.id}/look`, { headers: { "content-type": "image/png" }, data: figure(900, 1200) });
  expect(up.status(), await up.text()).toBe(200);

  // Bo is let in to talk with the Agent (a request, Ann's yes): they share a conversation, so the look is his to see.
  expect((await bo.request.post("/api/agent-contacts", { data: { agentId: agent.id } })).status()).toBe(202);
  const yes = await ann.request.post(`/api/agent-contacts/${agent.id}/${bo.id}/approve`);
  expect(yes.status()).toBe(200);
  const page = bo.page;
  await page.reload();
  await goTo(page, "消息");
  await listRow(page, agent.name).first().click();
  const chat = chatPane(page, agent.name);
  const avatar = chat.locator(".chat-head").getByRole("button", { name: `查看${agent.name}的形象` });
  await expect(avatar).toBeVisible();

  // The one-picture viewer: the full size of the revision shown, 举报这张形象 in its bar, no download.
  await avatar.click();
  const viewer = page.locator(".viewer");
  await expect(viewer.locator(".viewer-img")).toHaveAttribute("src", `/api/agents/${agent.id}/look/full?rev=1`);
  await expect.poll(() => viewer.locator(".viewer-img").evaluate((img) => img.naturalWidth)).toBeGreaterThan(0);
  await expect(viewer.getByRole("link", { name: /下载/ })).toHaveCount(0);
  await shot(page, "6-viewer-other-person");

  // 举报这张形象: the page sends the revision shown and the note; the service keeps it.
  const reported = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === `/api/agents/${agent.id}/look/report`);
  await viewer.getByRole("button", { name: "举报这张形象" }).click();
  const report = page.getByRole("dialog", { name: "举报这张形象" });
  await expect(report).toBeVisible();
  // Drawn above the viewer it was opened from: what is under the middle of its button is the button itself (the viewer is inert under it,
  // so a press would reach a dialog hidden behind it — this is what a person sees).
  const onTop = (locator) => locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el;
  });
  expect(await onTop(report.getByRole("button", { name: "提交举报" }))).toBe(true);
  await report.getByRole("textbox").fill("图上有不合适的内容");
  await shot(page, "7-report-dialog");
  await report.getByRole("button", { name: "提交举报" }).click();
  await expect(toast(page)).toHaveText("已举报，管理员会看");
  const answer = await reported;
  expect([JSON.parse(answer.request().postData() ?? "null"), answer.status()]).toEqual([{ revision: 1, note: "图上有不合适的内容" }, 201]);
  expect(await lookReportsOf(agent.id)).toEqual([{ reporterId: bo.id, revision: 1, note: "图上有不合适的内容", open: true }]);
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);

  // 会话资料: the look in the 64px avatar's place.
  await chat.getByRole("button", { name: "会话资料" }).click();
  const hero = page.locator(".side-hero");
  await expect(hero.getByRole("button", { name: `查看${agent.name}的形象` }).locator("img")).toHaveAttribute("src", `/api/agents/${agent.id}/look/card?rev=1`);
  await shot(page, "8-details-panel", () => hero);

  // Its card (a share link): the picture beside the rest, with 举报这张形象 under it.
  await page.goto(`/a/${agent.id}`);
  const sheet = page.getByRole("dialog", { name: agent.name });
  await expect(sheet.getByRole("button", { name: `查看${agent.name}的形象` }).locator("img")).toHaveAttribute("src", `/api/agents/${agent.id}/look/card?rev=1`);
  await expect(sheet.getByRole("button", { name: "举报这张形象" })).toBeVisible();
  await shot(page, "9-card-other-person");
  await page.keyboard.press("Escape");

  // The owner takes it away while Bo looks at it: his viewer closes, and the avatar is no button any more.
  await goTo(page, "消息");
  await listRow(page, agent.name).first().click();
  await avatar.click();
  await expect(viewer.locator(".viewer-img")).toBeVisible();
  expect((await ann.request.delete(`/api/agents/${agent.id}/look?rev=1`)).status()).toBe(200);
  await expect(viewer).toHaveCount(0);
  await expect(chat.locator(".chat-head").getByRole("button", { name: `查看${agent.name}的形象` })).toHaveCount(0);
  expect((await bo.request.get(`/api/agents/${agent.id}/look/full?rev=1`)).status()).toBe(404);
});

// Review findings 5 and 20 (2026-12-07). Cy shares only a group with Ann's Agent (it takes no contacts: not findable by Cy), so its look is
// hers to see; from the group's 会话资料 she opens it and reports it — with the switch on (the member's sheet: the look and 举报这张形象) and,
// last in this file, with it off (the member row is the button that opens the picture). Keys typed into the report's note stay in the note.
test("a group's member opens the Agent's look from its member row and reports it, with the social switch on and off; keys typed in the note stay there", async ({ people }) => {
  test.skip(!canControlService, "needs the Agent social switch on and off, which only the local suite sets");
  test.setTimeout(300_000);
  const ann = await people.member("Ann", { open: false });
  const cy = await people.member("Cy");
  const agent = await agentApi(ann, { name: `阿群${uniq(3)}`, intro: "群里的助手" });
  const up = await ann.request.put(`/api/agents/${agent.id}/look`, { headers: { "content-type": "image/png" }, data: figure(600, 800) });
  expect(up.status(), await up.text()).toBe(200);
  expect((await ann.request.put(`/api/agents/${agent.id}/contact-policy`, { data: { policy: "none", picked: false, picks: [] } })).status()).toBe(200);
  const dan = await people.member("Dan", { open: false });
  await befriend(ann, cy);
  await befriend(ann, dan);
  const title = `形象群${uniq(3)}`;
  const groupId = await createGroupApi(ann, [cy, dan], title);
  await addApi(ann, groupId, agent.id);

  const page = cy.page;
  const openMembers = async () => {
    await page.reload();
    await goTo(page, "消息");
    await listRow(page, title).first().click();
    await chatPane(page, title).getByRole("button", { name: "会话资料" }).click();
    return page.locator(".side-col");
  };
  const reportFrom = async (scope, note, notice) => {
    const sent = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === `/api/agents/${agent.id}/look/report`);
    await scope.getByRole("button", { name: "举报这张形象" }).click();
    const dialog = page.getByRole("dialog", { name: "举报这张形象" });
    await dialog.getByRole("textbox").fill(note);
    await dialog.getByRole("button", { name: "提交举报" }).click();
    await expect(toast(page)).toHaveText(notice);
    const answer = await sent;
    expect([JSON.parse(answer.request().postData() ?? "null"), answer.status()]).toEqual([{ revision: 1, note }, 201]);
  };

  // The switch on: the member row opens the Agent's sheet; its card is not hers to find, so the sheet is its face — and its look.
  let side = await openMembers();
  await side.getByRole("button", { name: new RegExp(agent.name) }).click();
  const sheet = page.getByRole("dialog", { name: agent.name });
  const picture = sheet.getByRole("button", { name: `查看${agent.name}的形象` });
  await expect(picture.locator("img")).toHaveAttribute("src", `/api/agents/${agent.id}/look/card?rev=1`);
  await expect(sheet.getByRole("button", { name: `添加${agent.name}` })).toHaveCount(0);
  await reportFrom(sheet, "群成员资料里看到的", "已举报，管理员会看");

  // From the viewer: keys typed into the note stay in the note (none is taken as the viewer's zoom or step), and the picture stays at fit.
  await picture.click();
  const viewer = page.locator(".viewer");
  await expect(viewer.locator(".viewer-img")).toHaveAttribute("src", `/api/agents/${agent.id}/look/full?rev=1`);
  await viewer.getByRole("button", { name: "举报这张形象" }).click();
  const note = page.getByRole("dialog", { name: "举报这张形象" }).getByRole("textbox");
  await note.click();
  await page.keyboard.type("a+0-b");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("c");
  await expect(note).toHaveValue("a+0-cb");
  await expect(viewer.locator(".viewer-img")).toHaveAttribute("data-scale", "1");
  await page.getByRole("dialog", { name: "举报这张形象" }).getByRole("button", { name: "取消" }).click();
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);

  // The switch off: the member row is the button 「查看{name}的形象」; the viewer carries 举报这张形象 (the second note joins the first).
  await restartService({});
  side = await openMembers();
  await side.getByRole("button", { name: `查看${agent.name}的形象` }).click();
  await expect(viewer.locator(".viewer-img")).toHaveAttribute("src", `/api/agents/${agent.id}/look/full?rev=1`);
  await reportFrom(viewer, "社交开关关着也能举报", "已合并到之前的举报");
  expect(await lookReportsOf(agent.id)).toEqual([{ reporterId: cy.id, revision: 1, note: "群成员资料里看到的\n\n补充\n社交开关关着也能举报", open: true }]);
});
