// Several attachments in one message, STEP-1 ACCEPTANCE in a real browser (design 2026-12-01 §3, §4.2, §5, §6.2, §6.4, §7.1, §10; T9).
// Covers:
// - switch-off guard at the shipped default (ATTACHMENTS_PER_MESSAGE=1);
// - picking an image, a PDF and a CSV, typing, removing one, sending at 360×780, 402×874 (touch) and desktop (no horizontal overflow,
//   44 px targets, 56 px / 64 px chip thumbnails across the 400 px breakpoint);
// - sending an album to an Agent: the model stub records binary parts (image + PDF) in order followed by the caption, and one reply;
// - the quiet line under a live reply when the model could not read part of the album (shown to the asker alone, never the owner);
// - pasting a PDF and dropping files onto the chat, then sending;
// - a single file staged on pick and sent on 发送 through the single-file route;
// - staged chips and a quote surviving a conversation switch;
// - two tabs of the same account uploading concurrently (per-tab staging, real 429 busy auto-retry, both albums arriving in both tabs);
// - clicking a reply's file citations (image opens the viewer, PDF highlights and scrolls its card).
import { createHash } from "node:crypto";
import http from "node:http";
import { test, expect } from "./support/fixtures.mjs";
import { befriend, signInApi, uniq } from "./support/accounts.mjs";
import { agentMessagesWith, composer, expectStored, messageList, messagesWith, openChat, rail, sendText, stageFiles, stagedChips, stagedList, waitStagedDone } from "./support/app.mjs";
import { canControlService, restartService } from "./support/control.mjs";
import { BASE_URL, REMOTE } from "./support/env.mjs";
import { png } from "./support/files.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { addApi, agentApi, groupApi } from "./support/tools.mjs";

const PHONE_360 = { viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const PHONE_402 = { viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };

const picture = (name, w = 64, h = 48) => ({ name, mimeType: "image/png", buffer: png(w, h) });
const pdf = (name, mark = name) => ({ name, mimeType: "application/pdf", buffer: Buffer.from(`%PDF-1.4\n% ${mark}\n%%EOF\n`, "latin1") });
const csv = (name, body = "item,qty\napple,3\n") => ({ name, mimeType: "text/csv", buffer: Buffer.from(body, "utf8") });
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const fileCard = (scope, name) => scope.getByRole("link", { name: new RegExp(`^下载 ${escapeRegExp(name)}，`) });
const noSideways = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

/** `person` in a new browser context of `options` (e.g. a phone), signed in, the app open: a watched page. */
async function openAs(people, person, options, label) {
  const context = await people.newContext(options);
  await signInApi(context.request, person);
  const page = await people.watchedPage(context, label);
  await page.goto("/");
  await expect(rail(page)).toBeVisible();
  return page;
}

/** A provider of `owner`'s on the local model stub, with `modelConfig` (`{name, vision?, pdf?, tools?}`); resolves with the Agent model choice. */
async function providerModel(owner, protocol, modelConfig) {
  const res = await owner.request.post("/api/providers", {
    data: {
      name: `prov-${uniq(6)}`,
      protocol,
      baseUrl: modelStub.baseUrl,
      apiKey: `sk-e2e-${uniq(8)}-not-real`,
      models: [modelConfig],
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const provider = await res.json();
  return { source: "provider", providerId: provider.id, model: modelConfig.name };
}

/** Interactive hit box of `locator`, unioning its border box with its positioned `::after` pseudo-element. */
async function hitBoxOf(locator) {
  return locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const after = getComputedStyle(el, "::after");
    let left = r.left;
    let right = r.right;
    let top = r.top;
    let bottom = r.bottom;
    if (after.content !== "none" && after.position === "absolute") {
      const padLeft = r.left + parseFloat(cs.borderLeftWidth || "0");
      const padRight = r.right - parseFloat(cs.borderRightWidth || "0");
      const padTop = r.top + parseFloat(cs.borderTopWidth || "0");
      const padBottom = r.bottom - parseFloat(cs.borderBottomWidth || "0");
      const aLeft = parseFloat(after.left);
      const aRight = parseFloat(after.right);
      const aTop = parseFloat(after.top);
      const aBottom = parseFloat(after.bottom);
      if (Number.isFinite(aLeft)) left = Math.min(left, padLeft + aLeft);
      if (Number.isFinite(aRight)) right = Math.max(right, padRight - aRight);
      if (Number.isFinite(aTop)) top = Math.min(top, padTop + aTop);
      if (Number.isFinite(aBottom)) bottom = Math.max(bottom, padBottom - aBottom);
    }
    return { x: left, y: top, width: right - left, height: bottom - top };
  });
}

/** Dispatches a real `ClipboardEvent("paste")` carrying `files` (and optional `text/plain`) onto `target`; returns whether `defaultPrevented`. */
async function pasteFiles(target, files, text = "") {
  const payload = files.map((f) => ({ name: f.name, mimeType: f.mimeType, bytes: [...f.buffer] }));
  return target.evaluate(
    (el, { items, plain }) => {
      const dt = new DataTransfer();
      for (const f of items) dt.items.add(new File([new Uint8Array(f.bytes)], f.name, { type: f.mimeType }));
      if (plain) dt.setData("text/plain", plain);
      const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    },
    { items: payload, plain: text },
  );
}

/** Dispatches `dragover` and `drop` with `files` onto `chat` (`<section class="chat">`). */
async function dropFiles(chat, files) {
  const payload = files.map((f) => ({ name: f.name, mimeType: f.mimeType, bytes: [...f.buffer] }));
  await chat.evaluate((el, items) => {
    const dt = new DataTransfer();
    for (const f of items) dt.items.add(new File([new Uint8Array(f.bytes)], f.name, { type: f.mimeType }));
    el.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
    el.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, payload);
}

/**
 * Holds all `count` (3) real server upload slots for `person` in `conversationId` using open streaming multipart requests,
 * verified without sleeps by polling until a probe upload receives HTTP 429 `{error: "rate_limited", reason: "busy"}`.
 * The server takes a slot only once it has read the request's session (attachments/routes.ts), so the first probe, sent a
 * few milliseconds after the holds, can be let in before one of them: that hold is answered 429 `busy` at once and holds
 * nothing, and every later probe would get a slot (201) until the poll gives up. So a hold answered before `release()` is
 * opened again and the probe waits for the next round, and a probe's 429 counts only while every hold is still open.
 * Calling `release()` finishes every open request cleanly (HTTP 201) so the server logs no errors.
 */
async function holdUploadSlots(person, conversationId, count = 3) {
  const cookies = await person.context.cookies(BASE_URL);
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  const target = new URL(`/api/conversations/${conversationId}/attachments`, BASE_URL);
  const openHold = (i) => {
    const boundary = `----af-e2e-hold-${uniq(8)}-${i}`;
    let resolveRes;
    const status = new Promise((resolve, reject) => {
      resolveRes = { resolve, reject };
    });
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: "POST",
        headers: {
          cookie: cookieHeader,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolveRes.resolve(res.statusCode));
      },
    );
    req.on("error", (err) => resolveRes.reject(err));
    req.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="hold-${i}.txt"\r\nContent-Type: text/plain\r\n\r\nholding-${i}`);
    const hold = { req, boundary, status, answered: null };
    // Answered before release: it holds no slot (429 when a probe was let in first; any other answer shows in the poll's value).
    status.then(
      (code) => (hold.answered = code),
      (err) => (hold.answered = err.code ?? "error"),
    );
    return hold;
  };
  const finish = ({ req, boundary, status }) => {
    if (!req.writableEnded && !req.destroyed) req.end(`\r\n--${boundary}--\r\n`);
    return status.catch(() => null);
  };
  const holds = Array.from({ length: count }, (_, i) => openHold(i));
  const release = () => Promise.all(holds.map(finish));
  try {
    await expect
      .poll(
        async () => {
          const early = holds.filter((h) => h.answered !== null).map((h) => h.answered);
          if (early.length > 0) {
            holds.forEach((h, i) => {
              if (h.answered === null) return;
              void finish(h);
              holds[i] = openHold(i);
            });
            return `holds answered before release (${early.join(", ")}): opened again`;
          }
          const probe = await person.request.post(`/api/conversations/${conversationId}/attachments`, {
            multipart: { file: { name: "probe.txt", mimeType: "text/plain", buffer: Buffer.from("probe") } },
          });
          if (holds.some((h) => h.answered !== null)) return "a hold was answered during the probe";
          if (probe.status() !== 429) return probe.status();
          const body = await probe.json().catch(() => ({}));
          return `${probe.status()}:${body.reason ?? ""}`;
        },
        { message: "all upload slots held (429 busy)", timeout: 15_000, intervals: [50, 100, 200] },
      )
      .toBe("429:busy");
  } catch (err) {
    await release();
    throw err;
  }
  return { release };
}

// --- 0. Shipped default (ATTACHMENTS_PER_MESSAGE=1): switch-off guard -------------------------------------------------------

test.describe("with the switch at its shipped default (ATTACHMENTS_PER_MESSAGE=1)", () => {
  test("staging 2 files disables 发送 with the site-limit reason; removing one sends through the single-file route", async ({ people }) => {
    test.skip(!canControlService, "checks the local service's shipped default before switching albums on");
    const ann = await people.member("Ann");
    const bo = await people.member("Bo");
    await befriend(ann, bo);
    expect(await (await ann.request.get("/api/site")).json()).toMatchObject({ attachmentsPerMessage: 1 });

    const tag = uniq(4);
    const chat = await openChat(ann.page, bo.displayName);
    const first = picture(`单发-${tag}.png`);
    const second = pdf(`多出-${tag}.pdf`);
    const sentPaths = [];
    ann.page.on("request", (req) => {
      if (req.method() === "POST" && /\/api\/conversations\/[^/]+\/(messages|albums)$/.test(new URL(req.url()).pathname)) {
        sentPaths.push(new URL(req.url()).pathname);
      }
    });

    await stageFiles(ann.page, bo.displayName, [first, second]);
    await waitStagedDone(chat, 2);
    const sendBtn = chat.getByRole("button", { name: "发送", exact: true });
    await expect(sendBtn).toBeDisabled();
    await expect(chat.locator(".composer")).toContainText("现在一条消息只能带 1 个附件");

    await chat.getByRole("button", { name: `移除 ${second.name}`, exact: true }).click();
    await waitStagedDone(chat, 1);
    await expect(sendBtn).toBeEnabled();
    await sendBtn.click();
    await expectStored(chat, first.name);
    expect(sentPaths).toHaveLength(1);
    expect(sentPaths[0]).toMatch(/\/messages$/);
    await expect(chat.locator(".album")).toHaveCount(0);
  });
});

// --- 1. Step 1 with albums switched on (ATTACHMENTS_PER_MESSAGE=10) ---------------------------------------------------------

test.describe("step-1 multi-attachment messages (ATTACHMENTS_PER_MESSAGE=10)", () => {
  test.beforeAll(async () => {
    if (canControlService) await restartService({ ATTACHMENTS_PER_MESSAGE: "10" });
  });
  test.afterAll(async () => {
    if (canControlService) await restartService({});
  });
  test.beforeEach(async () => {
    if (canControlService) await modelStub.reset();
  });

  test("pick image + PDF + CSV, type, remove one, send at desktop, 402×874 and 360×780: no horizontal overflow, 44 px targets, 56/64 px chip thumbs", async ({ people }) => {
    const ann = await people.member("Ann");
    const bo = await people.member("Bo");
    await befriend(ann, bo);
    expect(await (await ann.request.get("/api/site")).json()).toMatchObject({ attachmentsPerMessage: 10 });

    const boChat = await openChat(bo.page, ann.displayName);
    const tag = uniq(4);

    const viewports = [
      { label: "desktop", page: ann.page, phone: false, thumbPx: 64 },
      { label: "402", page: await openAs(people, ann, PHONE_402, "ann-402"), phone: true, thumbPx: 64 },
      { label: "360", page: await openAs(people, ann, PHONE_360, "ann-360"), phone: true, thumbPx: 56 },
    ];

    for (const { label, page, phone, thumbPx } of viewports) {
      const chat = await openChat(page, bo.displayName);
      const img = picture(`图-${label}-${tag}.png`);
      const doc = pdf(`合同-${label}-${tag}.pdf`);
      const sheet = csv(`表格-${label}-${tag}.csv`);
      const caption = `三选删一-${label}-${tag}`;

      await stageFiles(page, bo.displayName, [img, doc, sheet]);
      await expect(stagedList(chat)).toHaveAttribute("aria-label", "待发送的附件，共 3 个");
      await waitStagedDone(chat, 3);
      expect(await noSideways(page)).toBe(true);

      // Chip thumbnail size: 56 px under 400 px, 64 px at 400 px and above (design §5, T8 hardening).
      const thumbs = await chat.locator(".staging-thumb").evaluateAll((els) => els.map((el) => el.getBoundingClientRect()));
      expect(thumbs).toHaveLength(3);
      for (const box of thumbs) {
        expect(Math.abs(box.width - thumbPx), `${label} thumb width ${box.width}`).toBeLessThanOrEqual(1);
        expect(Math.abs(box.height - thumbPx), `${label} thumb height ${box.height}`).toBeLessThanOrEqual(1);
      }
      // Every chip's × hit area is at least 44×44 px (`::after` inset -10 px around 24 px).
      for (const name of [img.name, doc.name, sheet.name]) {
        const box = await hitBoxOf(chat.getByRole("button", { name: `移除 ${name}`, exact: true }));
        expect(box.width, `${label} × width for ${name}`).toBeGreaterThanOrEqual(44);
        expect(box.height, `${label} × height for ${name}`).toBeGreaterThanOrEqual(44);
      }

      // Type caption, remove the CSV, send the remaining 2 files as an album.
      await composer(chat).fill(caption);
      await chat.getByRole("button", { name: `移除 ${sheet.name}`, exact: true }).click();
      await expect(chat.getByRole("list", { name: "待发送的附件，共 2 个" })).toBeVisible();
      await expect(stagedChips(chat)).toHaveCount(2);
      if (!phone) await expect(composer(chat)).toBeFocused();

      const sendBtn = chat.getByRole("button", { name: "发送", exact: true });
      if (phone) {
        const sendBox = await sendBtn.boundingBox();
        expect(sendBox.height, `${label} 发送 height`).toBeGreaterThanOrEqual(44);
      }
      await sendBtn.click();
      await expect(stagedChips(chat)).toHaveCount(0);
      await expect(composer(chat)).toHaveValue("");

      // Album rendered cleanly without overflow and with 44 px targets.
      await expectStored(chat, caption);
      const item = messagesWith(chat, caption);
      await expect(item.locator(".album")).toHaveAttribute("data-count", "2");
      await expect(item.getByRole("button", { name: `图片 1/1：${img.name}`, exact: true })).toBeVisible();
      await expect(fileCard(item, doc.name)).toHaveAttribute("download", doc.name);
      await expect(fileCard(item, sheet.name)).toHaveCount(0);
      await expect(item).not.toContainText("刷新页面查看全部");

      expect(await noSideways(page)).toBe(true);
      const vw = page.viewportSize().width;
      const albumBox = await item.locator(".album").boundingBox();
      expect(albumBox.x).toBeGreaterThanOrEqual(0);
      expect(albumBox.x + albumBox.width).toBeLessThanOrEqual(vw + 0.5);
      if (!phone) expect(albumBox.width).toBeLessThanOrEqual(480.5);

      const cellBox = await item.locator(".album-cell").boundingBox();
      expect(Math.min(cellBox.width, cellBox.height)).toBeGreaterThanOrEqual(phone ? 72 : 44);
      // (A PDF's card opens in the app now, with its 下载 a link inside it: the card is the target that must be 44 px, as it was when
      // the whole card was the link.)
      const cardBox = await fileCard(item, doc.name).locator("xpath=ancestor-or-self::*[contains(concat(' ', normalize-space(@class), ' '), ' file-card ')][1]").boundingBox();
      expect(cardBox.height).toBeGreaterThanOrEqual(44);

      // Bo receives the same album live.
      await expectStored(boChat, caption);
      const boItem = messagesWith(boChat, caption);
      await expect(boItem.getByRole("button", { name: `图片 1/1：${img.name}`, exact: true })).toBeVisible();
      await expect(fileCard(boItem, doc.name)).toHaveAttribute("download", doc.name);
    }
  });

  test("album sent to an Agent: model stub records binary parts (2 files in order then caption) and one reply", async ({ people }) => {
    test.skip(!canControlService, "needs the local service and its model stub");
    const ann = await people.member("Ann");
    const tag = uniq(4);
    const model = await providerModel(ann, "openai_chat", { name: "stub-vision-pdf", vision: true, pdf: true, tools: true });
    const agent = await agentApi(ann, { name: `相册助手${tag}`, model });
    const chat = await openChat(ann.page, agent.name);

    const img = picture(`照片-${tag}.png`);
    const doc = pdf(`报告-${tag}.pdf`, `pdf-${tag}`);
    const sheet = csv(`删掉-${tag}.csv`, "k,v\ndrop,1\n");
    const caption = `请看这两个文件-${tag}`;
    const answer = `两个文件都看到了。${tag}`;

    await stageFiles(ann.page, agent.name, [img, doc, sheet]);
    await waitStagedDone(chat, 3);
    await composer(chat).fill(caption);
    await chat.getByRole("button", { name: `移除 ${sheet.name}`, exact: true }).click();
    await expect(stagedChips(chat)).toHaveCount(2);

    await modelStub.reply(answer);
    await chat.getByRole("button", { name: "发送", exact: true }).click();

    await expectStored(chat, caption);
    const reply = agentMessagesWith(chat, answer);
    await expect(reply).toHaveCount(1);
    await expect(reply.locator(".msg-coverage")).toHaveCount(0);

    // Exactly one model call for the album, carrying both binary parts in order followed by the caption.
    const calls = await modelStub.calls();
    expect(calls, "one model call for the whole album").toHaveLength(1);
    const [call] = calls;
    expect(call.binaryParts).toEqual([
      { type: "image", mime: "image/png", bytes: img.buffer.length, sha256: sha256(img.buffer) },
      { type: "file", name: doc.name, mime: "application/pdf", bytes: doc.buffer.length, sha256: sha256(doc.buffer) },
    ]);
    const parts = call.userParts.at(-1);
    const iImgLabel = parts.findIndex((p) => p.type === "text" && p.text.includes(img.name));
    const iImgBin = parts.findIndex((p) => p.type === "image" && p.sha256 === sha256(img.buffer));
    const iPdfLabel = parts.findIndex((p) => p.type === "text" && p.text.includes(doc.name));
    const iPdfBin = parts.findIndex((p) => p.type === "file" && p.sha256 === sha256(doc.buffer));
    const iCaption = parts.findIndex((p) => p.type === "text" && p.text.includes(caption));
    expect([iImgLabel, iImgBin, iPdfLabel, iPdfBin, iCaption].every((i) => i >= 0), JSON.stringify(parts)).toBe(true);
    expect(iImgLabel).toBeLessThan(iImgBin);
    expect(iImgBin).toBeLessThan(iPdfLabel);
    expect(iPdfLabel).toBeLessThan(iPdfBin);
    expect(iPdfBin).toBeLessThan(iCaption);
    expect(JSON.stringify(parts)).not.toContain(sheet.name);
  });

  test("the quiet line on a live album reply: shown to the asker alone when the model cannot read one of the files", async ({ people }) => {
    test.skip(!canControlService, "needs the local service and its model stub");
    const ann = await people.member("Ann");
    const bo = await people.member("Bo");
    const cy = await people.member("Cy");
    await befriend(ann, bo);
    await befriend(ann, cy);
    const tag = uniq(4);
    // Vision on, PDF off: image + CSV are shown, PDF is omitted (`no_pdf`).
    const model = await providerModel(ann, "openai_chat", { name: "stub-vision-only", vision: true, pdf: false, tools: true });
    const agent = await agentApi(ann, { name: `读图${tag}`, model });
    const group = await groupApi(ann, [bo, cy], `静默行群${tag}`);
    await addApi(ann, group.id, agent.id);

    const annChat = await openChat(ann.page, group.title);
    const boChat = await openChat(bo.page, group.title);

    const img = picture(`图-${tag}.png`);
    const doc = pdf(`手册-${tag}.pdf`);
    const sheet = csv(`数据-${tag}.csv`, `col,val\nkey_${tag},42\n`);
    const caption = `@${agent.handle} 帮看这三个-${tag}`;
    const answer = `我看了图片和表格。${tag}`;

    await stageFiles(bo.page, group.title, [img, doc, sheet]);
    await waitStagedDone(boChat, 3);
    await composer(boChat).fill(caption);
    await modelStub.reply(answer);
    await boChat.getByRole("button", { name: "发送", exact: true }).click();

    // Bo (the asker) sees one reply and ONE quiet line naming the omitted PDF; Ann (the Agent's owner, not the asker) sees no line.
    const boReply = agentMessagesWith(boChat, answer);
    await expect(boReply).toHaveCount(1);
    await expect(boReply.locator(".msg-coverage")).toHaveText(["只看了 2/3 个附件：1 个 PDF 当前模型读不了"]);
    await expect(messageList(boChat).locator("li.msg.mine .msg-coverage")).toHaveCount(0);

    const annReply = agentMessagesWith(annChat, answer);
    await expect(annReply).toHaveCount(1);
    await expect(annReply.locator(".msg-coverage")).toHaveCount(0);

    const calls = await modelStub.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0].binaryParts).toEqual([{ type: "image", mime: "image/png", bytes: img.buffer.length, sha256: sha256(img.buffer) }]);
    expect(JSON.stringify(calls[0].userParts)).toContain(`key_${tag}`);
  });

  test("paste a PDF and drop files onto the chat, then send as an album", async ({ people }) => {
    const ann = await people.member("Ann");
    const bo = await people.member("Bo");
    await befriend(ann, bo);
    const annChat = await openChat(ann.page, bo.displayName);
    const boChat = await openChat(bo.page, ann.displayName);
    const tag = uniq(4);

    const pasted = pdf(`粘贴-${tag}.pdf`);
    const droppedImg = picture(`拖入图-${tag}.png`);
    const droppedCsv = csv(`拖入表-${tag}.csv`);
    const droppedEmpty = { name: `空文件-${tag}.dat`, mimeType: "", buffer: Buffer.alloc(0) };

    const box = composer(annChat);
    await box.focus();
    const prevented = await pasteFiles(box, [pasted]);
    expect(prevented).toBe(true);
    await expect(annChat.getByRole("list", { name: "待发送的附件，共 1 个" })).toBeVisible();
    await waitStagedDone(annChat, 1);
    await expect(messageList(annChat).getByRole("listitem")).toHaveCount(0);

    await dropFiles(annChat, [droppedImg, droppedCsv, droppedEmpty]);
    await expect(annChat.getByRole("list", { name: "待发送的附件，共 4 个" })).toBeVisible();
    await waitStagedDone(annChat, 4);
    await expect(annChat.locator(".staging-name")).toHaveText([pasted.name, droppedImg.name, droppedCsv.name, droppedEmpty.name]);

    const caption = `粘贴和拖拽-${tag}`;
    await box.fill(caption);
    await annChat.getByRole("button", { name: "发送", exact: true }).click();

    for (const chat of [annChat, boChat]) {
      await expectStored(chat, caption);
      const item = messagesWith(chat, caption);
      await expect(item.locator(".album")).toHaveAttribute("data-count", "4");
      await expect(item.getByRole("button", { name: `图片 1/1：${droppedImg.name}`, exact: true })).toBeVisible();
      await expect(fileCard(item, pasted.name)).toHaveAttribute("download", pasted.name);
      await expect(fileCard(item, droppedCsv.name)).toHaveAttribute("download", droppedCsv.name);
      await expect(fileCard(item, droppedEmpty.name)).toHaveAttribute("download", droppedEmpty.name);
    }
  });

  test("a single file: pick stages it without sending; 发送 sends it through the single-file route", async ({ people }) => {
    const ann = await people.member("Ann");
    const bo = await people.member("Bo");
    await befriend(ann, bo);
    const annChat = await openChat(ann.page, bo.displayName);
    const boChat = await openChat(bo.page, ann.displayName);
    const tag = uniq(4);

    const sentPaths = [];
    ann.page.on("request", (req) => {
      if (req.method() === "POST" && /\/api\/conversations\/[^/]+\/(messages|albums)$/.test(new URL(req.url()).pathname)) {
        sentPaths.push(new URL(req.url()).pathname);
      }
    });

    const one = picture(`单张-${tag}.png`);
    await stageFiles(ann.page, bo.displayName, one, "选择图片或视频");
    await expect(annChat.getByRole("list", { name: "待发送的附件，共 1 个" })).toBeVisible();
    await waitStagedDone(annChat, 1);
    expect(sentPaths).toHaveLength(0);
    await expect(messageList(annChat).getByRole("listitem")).toHaveCount(0);

    await annChat.getByRole("button", { name: "发送", exact: true }).click();
    await expect(stagedChips(annChat)).toHaveCount(0);
    await expectStored(annChat, one.name);
    await expectStored(boChat, one.name);
    expect(sentPaths).toHaveLength(1);
    expect(sentPaths[0]).toMatch(/\/messages$/);
    await expect(annChat.locator(".album")).toHaveCount(0);
  });

  test("staged chips and the quote survive a conversation switch and send together", async ({ people }) => {
    const ann = await people.member("Ann");
    const bo = await people.member("Bo");
    const cy = await people.member("Cy");
    await befriend(ann, bo);
    await befriend(ann, cy);
    const tag = uniq(4);

    const boChatOnBo = await openChat(bo.page, ann.displayName);
    const quotedText = `请引用我-${tag}`;
    await sendText(bo.page, ann.displayName, quotedText);

    const boChat = await openChat(ann.page, bo.displayName);
    const targetMsg = messagesWith(boChat, quotedText);
    await expect(targetMsg).toHaveCount(1);
    await targetMsg.hover();
    await targetMsg.getByRole("button", { name: "回复" }).click();
    await expect(boChat.locator(".reply-chip")).toContainText(quotedText);

    const f1 = picture(`留住1-${tag}.png`);
    const f2 = pdf(`留住2-${tag}.pdf`);
    const draft = `切走再回来-${tag}`;
    await stageFiles(ann.page, bo.displayName, [f1, f2]);
    await waitStagedDone(boChat, 2);
    await composer(boChat).fill(draft);

    // Switch to Cy: none of Bo's staging, quote or draft leaks here.
    const cyChat = await openChat(ann.page, cy.displayName);
    await expect(stagedChips(cyChat)).toHaveCount(0);
    await expect(cyChat.locator(".reply-chip")).toHaveCount(0);
    await expect(composer(cyChat)).toHaveValue("");
    await sendText(ann.page, cy.displayName, `先和Cy打招呼-${tag}`);

    // Switch back to Bo: quote, both chips and draft are intact.
    const boChatAgain = await openChat(ann.page, bo.displayName);
    await expect(boChatAgain.locator(".reply-chip")).toContainText(quotedText);
    await expect(boChatAgain.getByRole("list", { name: "待发送的附件，共 2 个" })).toBeVisible();
    await waitStagedDone(boChatAgain, 2);
    await expect(boChatAgain.locator(".staging-name")).toHaveText([f1.name, f2.name]);
    await expect(composer(boChatAgain)).toHaveValue(draft);

    await boChatAgain.getByRole("button", { name: "发送", exact: true }).click();
    await expect(stagedChips(boChatAgain)).toHaveCount(0);
    await expect(boChatAgain.locator(".reply-chip")).toHaveCount(0);

    for (const chat of [boChatAgain, boChatOnBo]) {
      await expectStored(chat, draft);
      const album = messagesWith(chat, draft);
      await expect(album.locator("blockquote")).toContainText(quotedText);
      await expect(album.getByRole("button", { name: `图片 1/1：${f1.name}`, exact: true })).toBeVisible();
      await expect(fileCard(album, f2.name)).toHaveAttribute("download", f2.name);
    }
  });

  test("two tabs of the same account uploading at the same time: isolated staging, 429 busy auto-retry, both albums sent", async ({ people }) => {
    const ann = await people.member("Ann");
    const bo = await people.member("Bo");
    const dm = await befriend(ann, bo);
    const tab1 = ann.page;
    const tab2 = await people.openApp(ann);
    const chat1 = await openChat(tab1, bo.displayName);
    const chat2 = await openChat(tab2, bo.displayName);
    const boChat = await openChat(bo.page, ann.displayName);
    const tag = uniq(4);

    const files1 = [picture(`页一图-${tag}.png`), csv(`页一表-${tag}.csv`)];
    const files2 = [picture(`页二图-${tag}.png`), pdf(`页二文-${tag}.pdf`)];

    if (!REMOTE) {
      // Hold all 3 real server upload slots so tab 2 meets a real 429 `busy` and recovers by itself once the slots free.
      const busySeen = [];
      tab2.on("response", async (res) => {
        if (res.status() === 429 && new URL(res.url()).pathname.endsWith("/attachments")) {
          const body = await res.json().catch(() => ({}));
          if (body?.reason === "busy") busySeen.push(body);
        }
      });
      const held = await holdUploadSlots(ann, dm, 3);
      try {
        await chat2.getByLabel("选择文件").setInputFiles(files2);
        await expect.poll(() => busySeen.length, { message: "tab 2 hit real 429 busy", timeout: 15_000 }).toBeGreaterThanOrEqual(1);
        // Chips wait to retry by themselves (never marked failed), and tab 1 stages independently.
        await expect(chat2.locator(".staging-chip.failed")).toHaveCount(0);
        await expect(stagedChips(chat1)).toHaveCount(0);
      } finally {
        const statuses = await held.release();
        expect(statuses).toEqual([201, 201, 201]);
      }
      // Now tab 1 stages and uploads while tab 2 retries its busy chips.
      await chat1.getByLabel("选择文件").setInputFiles(files1);
    } else {
      await Promise.all([chat1.getByLabel("选择文件").setInputFiles(files1), chat2.getByLabel("选择文件").setInputFiles(files2)]);
    }

    // Both tabs settle to `已上传` without user retry, each holding only its own chips.
    await waitStagedDone(chat1, 2);
    await waitStagedDone(chat2, 2);
    await expect(chat1.locator(".staging-name")).toHaveText(files1.map((f) => f.name));
    await expect(chat2.locator(".staging-name")).toHaveText(files2.map((f) => f.name));

    const cap1 = `标签页一-${tag}`;
    const cap2 = `标签页二-${tag}`;
    await composer(chat1).fill(cap1);
    await composer(chat2).fill(cap2);
    await Promise.all([
      chat1.getByRole("button", { name: "发送", exact: true }).click(),
      chat2.getByRole("button", { name: "发送", exact: true }).click(),
    ]);

    for (const chat of [chat1, chat2, boChat]) {
      await expectStored(chat, cap1);
      await expectStored(chat, cap2);
    }
  });

  test("a cited file of an album opens: image citation opens the viewer, PDF citation marks and scrolls its card (Anthropic protocol binary parts too)", async ({ people }) => {
    test.skip(!canControlService, "needs the local service and its model stub");
    const ann = await people.member("Ann");
    const tag = uniq(4);
    const model = await providerModel(ann, "anthropic", { name: "stub-cite-anthropic", vision: true, pdf: true, tools: true });
    const agent = await agentApi(ann, { name: `引文${tag}`, model });
    const chat = await openChat(ann.page, agent.name);

    const img = picture(`配图-${tag}.png`);
    const doc = pdf(`明细-${tag}.pdf`, `cite-${tag}`);
    const sheet = csv(`附表-${tag}.csv`, "a,b\n9,8\n");
    const caption = `请引用图片和明细-${tag}`;
    const answer = `结论见配图{{f1}}与明细{{f2}}。${tag}`;

    await stageFiles(ann.page, agent.name, [img, doc, sheet]);
    await waitStagedDone(chat, 3);
    await composer(chat).fill(caption);
    await modelStub.reply(answer);
    await chat.getByRole("button", { name: "发送", exact: true }).click();

    const reply = agentMessagesWith(chat, `结论见配图`).filter({ hasText: tag });
    await expect(reply).toHaveCount(1);
    const cites = reply.locator("sup.cite button");
    await expect(cites).toHaveCount(2);

    // Anthropic binary parts (image + document) are recorded too.
    const calls = await modelStub.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toMatch(/\/messages$/);
    expect(calls[0].binaryParts).toEqual([
      { type: "image", mime: "image/png", bytes: img.buffer.length, sha256: sha256(img.buffer) },
      { type: "file", name: doc.name, mime: "application/pdf", bytes: doc.buffer.length, sha256: sha256(doc.buffer) },
    ]);

    const album = messagesWith(chat, caption);
    // 1st citation (f1 = image): opens the image viewer on that picture; Esc closes it.
    await cites.nth(0).click();
    const viewer = ann.page.getByRole("dialog", { name: img.name });
    await expect(viewer).toBeVisible();
    await ann.page.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
    // Wait for the first jump's flash to finish so the second jump gets a full highlight window (no fixed sleep).
    await expect(album).not.toHaveClass(/flash/);

    // 2nd citation (f2 = PDF): marks that PDF's card with `data-cited` and scrolls it into view (not the CSV).
    await cites.nth(1).click();
    await expect(ann.page.getByRole("dialog")).toHaveCount(0);
    const pdfRow = album.locator(".album-files > li").filter({ has: fileCard(ann.page, doc.name) });
    const csvRow = album.locator(".album-files > li").filter({ has: fileCard(ann.page, sheet.name) });
    await expect(pdfRow).toHaveAttribute("data-cited", "");
    await expect(pdfRow).toBeInViewport();
    await expect(csvRow).not.toHaveAttribute("data-cited", "");
  });
});
