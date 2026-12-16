// Several attachments in one message, STEP-0 ACCEPTANCE in a real browser (design 2026-12-01 §3, §7.3, §10; T4). No route writes an
// album in step 0: the albums here are stored straight in the suite's database (support/albums.mjs) from files uploaded through the
// real route, then read by the web at 360 × 780, 402 × 874 (touch) and on a desktop: the grid and the cards, the caption, a quote of
// an album, the list's line, the viewer stepping through an album, the bubble menu's per-file 下载, a search by a file's name; a tab
// from before step 0 (one that knows only `attachment` and `text`) sees the first file, the caption and the hint; a reply's quiet line
// for an album and for a single file; and `/api/site` says 1. Local mode only (it writes the database).
import { test, expect } from "./support/fixtures.mjs";
import { befriend, signInApi, uniq } from "./support/accounts.mjs";
import { agentMessagesWith, listRow, messageList, messagesWith, openChat, rail, searchEverywhere } from "./support/app.mjs";
import { albumHint, legacyAnswer, storeAgentReply, storeAlbum, storeOneFile, uploadApi } from "./support/albums.mjs";
import { REMOTE } from "./support/env.mjs";
import { png } from "./support/files.mjs";
import { agentApi } from "./support/tools.mjs";

// Local mode only, decided before any test seeds anything: remotely (E2E_REMOTE_ALL=1 runs untagged specs) no account is made and no
// file uploaded only for the database helper to refuse afterwards (T4 part 3, item 6).
test.skip(REMOTE, "stores albums straight in the suite's database (support/albums.mjs): local mode only");

const PHONE_360 = { viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const PHONE_402 = { viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };

const picture = (name) => ({ name, mimeType: "image/png", buffer: png(48, 36) });
const pdf = (name) => ({ name, mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%%EOF\n", "latin1") });
const csv = (name) => ({ name, mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n", "utf8") });
const noSideways = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

/** `person` (an account of `people`) in a new browser context of `options` (a phone), signed in, the app open: a watched page. */
async function openAs(people, person, options, label) {
  const context = await people.newContext(options);
  await signInApi(context.request, person);
  const page = await people.watchedPage(context, label);
  await page.goto("/");
  await expect(rail(page)).toBeVisible();
  return page;
}

/**
 * Ann and Bo, friends; in their direct chat, by Ann (stored as albums, oldest first): A two pictures with a caption; B three pictures,
 * no caption; then Bo's text quoting B (sent through the route); C ten files — six pictures, two PDFs, two CSVs — with a caption; D a
 * PDF and a CSV with a caption, quoting A. Nobody's app is open yet.
 */
async function seed(people) {
  const tag = uniq(4);
  const ann = await people.member("Ann", { open: false });
  const bo = await people.member("Bo", { open: false });
  const dm = await befriend(ann, bo);
  const up = async (files) => {
    const ids = [];
    for (const f of files) ids.push(await uploadApi(ann, dm, f));
    return { files, ids };
  };
  const A = await up([picture(`甲1-${tag}.png`), picture(`甲2-${tag}.png`)]);
  const B = await up([1, 2, 3].map((n) => picture(`乙${n}-${tag}.png`)));
  const C = await up([...[1, 2, 3, 4, 5, 6].map((n) => picture(`丙${n}-${tag}.png`)), pdf(`丙合同-${tag}.pdf`), pdf(`丙报价-${tag}.pdf`), csv(`丙表一-${tag}.csv`), csv(`丙表二-${tag}.csv`)]);
  const D = await up([pdf(`丁说明-${tag}.pdf`), csv(`丁数据-${tag}.csv`)]);
  const captions = { A: `两张-${tag}`, C: `十个-${tag}`, D: `文档-${tag}` };
  const seqs = {};
  seqs.A = await storeAlbum(ann, dm, A.ids, captions.A);
  seqs.B = await storeAlbum(ann, dm, B.ids, "");
  const quoteB = `看第二组-${tag}`;
  const sent = await bo.request.post(`/api/conversations/${dm}/messages`, { data: { clientTxn: `q${uniq(8)}`, text: quoteB, replyToSeq: seqs.B } });
  expect(sent.status(), await sent.text()).toBe(201);
  seqs.C = await storeAlbum(ann, dm, C.ids, captions.C);
  seqs.D = await storeAlbum(ann, dm, D.ids, captions.D, { replyToSeq: seqs.A });
  return { tag, ann, bo, dm, A, B, C, D, captions, quoteB, seqs };
}

/** The message of `chat` that holds the album cell named `label` (「图片 i/N：name」). */
const albumWithCell = (chat, label) => messageList(chat).getByRole("listitem").filter({ has: chat.page().getByRole("button", { name: label, exact: true }) });
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const fileCard = (scope, name) => scope.getByRole("link", { name: new RegExp(`^下载 ${escapeRegExp(name)}，`) });

/** What every width must show of the seeded albums in Bo's open chat with Ann. */
async function expectAlbumsDrawn(page, s, { phone }) {
  const chat = await openChat(page, s.ann.displayName);
  const A = albumWithCell(chat, `图片 1/2：${s.A.files[0].name}`);
  const B = albumWithCell(chat, `图片 1/3：${s.B.files[0].name}`);
  const C = messagesWith(chat, s.captions.C);
  const D = messagesWith(chat, s.captions.D);
  for (const m of [A, B, C, D]) await expect(m).toHaveCount(1);

  // A: two pictures in two columns, each cell named by its place and file; the caption under them; no hint anywhere.
  await expect(A.locator(".album-grid")).toHaveAttribute("data-cells", "2");
  await expect(A.getByRole("button", { name: `图片 2/2：${s.A.files[1].name}`, exact: true })).toBeVisible();
  await expect(A.locator(".bubble")).toContainText(s.captions.A);
  // B: three cells (one wide over two), no caption bubble.
  await expect(B.locator(".album-grid")).toHaveAttribute("data-cells", "3");
  await expect(B.locator(".album-cell")).toHaveCount(3);
  await expect(B.locator(".bubble")).toHaveCount(0);
  // C: six cells and four cards, each card downloading under its own name; the caption.
  await expect(C.locator(".album-grid")).toHaveAttribute("data-cells", "6");
  await expect(C.locator(".album-cell")).toHaveCount(6);
  await expect(C.locator(".album-files > li")).toHaveCount(4);
  for (const f of s.C.files.slice(6)) await expect(fileCard(C, f.name)).toHaveAttribute("download", f.name);
  await expect(C.locator(".bubble")).toContainText(s.captions.C);
  // D: documents only (no grid), its caption and its quote of A: A's caption, by Ann.
  await expect(D.locator(".album-grid")).toHaveCount(0);
  await expect(D.locator(".album-files > li")).toHaveCount(2);
  await expect(D.locator("blockquote")).toContainText(s.captions.A);
  await expect(D.locator("blockquote")).toContainText(s.ann.displayName);
  // Bo's quote of the captionless B: how many files.
  await expect(messagesWith(chat, s.quoteB).locator("blockquote")).toContainText("3 个附件");
  // The old readers' hint is never drawn by this bundle.
  await expect(messageList(chat)).not.toContainText("刷新页面查看全部");

  // Nothing scrolls sideways; every album lies inside the screen; on a phone each cell is at least 72 px and each card a 44 px target,
  // on a desktop an album is at most 480 px wide.
  expect(await noSideways(page)).toBe(true);
  const width = page.viewportSize().width;
  for (const m of [A, B, C, D]) {
    const box = await m.locator(".album").boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width + 0.5);
    if (!phone) expect(box.width).toBeLessThanOrEqual(480.5);
  }
  if (phone) {
    const cells = await C.locator(".album-cell").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width));
    for (const w of cells) expect(w).toBeGreaterThanOrEqual(72);
    const cards = await C.locator(".album-files .file-card").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
    for (const h of cards) expect(h).toBeGreaterThanOrEqual(44);
  }
  return { chat, A, C };
}

test("albums stored as step 0 reads them are drawn at 360, 402 and on a desktop: grid, cards, caption, quote, list line, viewer, menu, search", async ({ people }) => {
  const s = await seed(people);

  // The service reads album A as §4.4 says, to Bo: its files, its caption, `text` = caption + hint, `attachment` = the first file.
  const one = await (await s.bo.request.get(`/api/conversations/${s.dm}/messages/${s.seqs.A}`)).json();
  expect(one.message.attachments.map((f) => f.id)).toEqual(s.A.ids);
  expect(one.message.caption).toBe(s.captions.A);
  expect(one.message.text).toBe(`${s.captions.A}${albumHint(2)}`);
  expect(one.message.attachment).toEqual(one.message.attachments[0]);

  // A desktop.
  const desk = await people.openApp(s.bo);
  const { A } = await expectAlbumsDrawn(desk, s, { phone: false });
  // The list's line: the newest message, D, documents only — 「[2 个文件]」 and its caption.
  await expect(listRow(desk, s.ann.displayName).first()).toContainText(`[2 个文件]${s.captions.D}`);
  // The viewer opens at the cell and steps through the album, then on to the next album's pictures; Esc gives the focus back.
  const opener = A.getByRole("button", { name: `图片 1/2：${s.A.files[0].name}`, exact: true });
  await opener.click();
  await expect(desk.getByRole("dialog", { name: s.A.files[0].name })).toBeVisible();
  const viewer = desk.getByRole("dialog");
  await expect(viewer.locator(".viewer-count")).toHaveText("1 / 11");
  await desk.keyboard.press("ArrowRight");
  await expect(desk.getByRole("dialog", { name: s.A.files[1].name })).toBeVisible();
  await expect(viewer.locator(".viewer-count")).toHaveText("2 / 11");
  await desk.keyboard.press("ArrowRight");
  await expect(desk.getByRole("dialog", { name: s.B.files[0].name })).toBeVisible();
  await expect(viewer.locator(".viewer-count")).toHaveText("3 / 11");
  await desk.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await expect(opener).toBeFocused();
  // The bubble menu of an album: 回复, then one 下载 for each of its files, under its own name.
  await opener.click({ button: "right" });
  const menu = desk.getByRole("menu", { name: "消息操作" });
  await expect(menu).toBeVisible();
  // (Ann's album, read by Bo: someone else's message ends its menu with 举报, migration 150.)
  await expect(menu.getByRole("menuitem")).toHaveText(["回复", `下载 ${s.A.files[0].name}`, `下载 ${s.A.files[1].name}`, "举报"]);
  await desk.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  // A search by C's second PDF: the hit names that file first, then how many files, then the caption.
  await searchEverywhere(desk, `丙报价-${s.tag}`);
  const hit = desk.getByRole("button").filter({ hasText: "等 10 个附件" });
  await expect(hit).toHaveCount(1);
  await expect(hit).toContainText(`丙报价-${s.tag}.pdf`);

  // Two phones.
  for (const [options, label] of [
    [PHONE_402, "bo-402"],
    [PHONE_360, "bo-360"],
  ]) {
    const phone = await openAs(people, s.bo, options, label);
    await expectAlbumsDrawn(phone, s, { phone: true });
  }

  // Step 0 advertises one attachment a message, whatever is stored.
  expect(await (await s.bo.request.get("/api/site")).json()).toMatchObject({ attachmentsPerMessage: 1 });
});

test("a tab from before step 0 (it knows only `attachment` and `text`) shows an album's first file, its caption and 「（共 N 个附件，刷新页面查看全部）」", async ({ people }) => {
  const s = await seed(people);
  // Bo's tab reads every message as an old bundle does: nothing of `attachments`, `caption` or a quote's `attachmentCount` reaches it.
  const context = await people.newContext(PHONE_360);
  await signInApi(context.request, s.bo);
  const page = await people.watchedPage(context, "bo-old");
  await page.route(
    (url) => /^\/api\/(sync|conversations\/[^/]+\/messages(\/\d+)?)$/.test(url.pathname),
    async (route) => {
      const response = await route.fetch();
      if (!(response.headers()["content-type"] ?? "").includes("application/json")) return route.fulfill({ response });
      return route.fulfill({ response, json: legacyAnswer(await response.json()) });
    },
  );
  await page.goto("/");
  await expect(rail(page)).toBeVisible();
  const chat = await openChat(page, s.ann.displayName);

  // No album is drawn: each is its first file with the caption and the hint. (Found by the picture itself: a quote of an album names
  // its first file to such a tab, so the quoting messages hold the name as text too.)
  const withPicture = (name) => messageList(chat).getByRole("listitem").filter({ has: page.locator(`img[alt=${JSON.stringify(name)}]`) });
  await expect(chat.locator(".album")).toHaveCount(0);
  const A = withPicture(s.A.files[0].name);
  await expect(A).toHaveCount(1);
  await expect(A).toContainText(`${s.captions.A}${albumHint(2)}`);
  await expect(chat.locator(`img[alt=${JSON.stringify(s.A.files[1].name)}]`)).toHaveCount(0);
  const B = withPicture(s.B.files[0].name);
  await expect(B).toHaveCount(1);
  await expect(B).toContainText(albumHint(3));
  const C = withPicture(s.C.files[0].name);
  await expect(C).toHaveCount(1);
  await expect(C).toContainText(`${s.captions.C}${albumHint(10)}`);
  // A quote of an album reads to it as a quote of its first file (Bo's of B, D's of A).
  await expect(messagesWith(chat, s.quoteB).locator("blockquote")).toContainText(s.B.files[0].name);
  // D's first file is a PDF: its card, then the caption and the hint.
  const D = messagesWith(chat, `${s.captions.D}${albumHint(2)}`);
  await expect(D).toHaveCount(1);
  await expect(fileCard(D, s.D.files[0].name)).toHaveAttribute("download", s.D.files[0].name);
  await expect(fileCard(chat, s.D.files[1].name)).toHaveCount(0);
  expect(await noSideways(page)).toBe(true);
});

test("a reply's ONE quiet line, to its asker: an album part of which its model did not look at and a single file it did not, summed", async ({ people }) => {
  const tag = uniq(4);
  const ann = await people.member("Ann", { open: false });
  const name = `看图${tag}`;
  const agent = await agentApi(ann, { name });
  const conv = agent.conversationId;
  const photo = await uploadApi(ann, conv, picture(`照片-${tag}.png`));
  const table = await uploadApi(ann, conv, csv(`表格-${tag}.csv`));
  const album = await storeAlbum(ann, conv, [photo, table], "这两个是什么");
  const contract = await uploadApi(ann, conv, pdf(`合同-${tag}.pdf`));
  const single = await storeOneFile(ann, conv, contract, "还有这个");
  const replyText = `看过了-${tag}`;
  await storeAgentReply({
    conversationId: conv,
    agentId: agent.id,
    ownerId: ann.id,
    coversSeq: single,
    text: replyText,
    coverage: [
      { seq: album, senderId: ann.id, n: 2, items: [{ i: 1, id: photo, state: "shown" }, { i: 2, id: table, state: "omitted", reason: "budget" }] },
      { seq: single, senderId: ann.id, n: 1, items: [{ i: 1, id: contract, state: "omitted", reason: "pdf_size" }] },
    ],
  });
  for (const page of [await people.openApp(ann), await openAs(people, ann, PHONE_360, "ann-360")]) {
    const chat = await openChat(page, name);
    const reply = agentMessagesWith(chat, replyText);
    await expect(reply).toHaveCount(1);
    // One line for the reply, however many of her messages it covers (the owner's rule, T4 part 2): 2 + 1 files, 1 looked at.
    await expect(reply.locator(".msg-coverage")).toHaveText(["只看了 1/3 个附件：1 个放不下（这次对话内容太多），1 个PDF 超过 10 MB"]);
    // Under the reply alone: never under the asker's own messages.
    await expect(messageList(chat).locator("li.msg.mine .msg-coverage")).toHaveCount(0);
    expect(await noSideways(page)).toBe(true);
  }
});
