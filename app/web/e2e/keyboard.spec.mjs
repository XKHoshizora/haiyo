// The chat composer and the on-screen keyboard, in the three keyboard modes, each reached the automatic way (ui/kbdFlags.js `keyboardMode`; no query flag):
// - design3 — the browser says it is iPhone Safari (its user agent; an iPad, even Safari's desktop-class UA with touch, is old): design 3
//   (.superpowers/sdd/2026-11-22-polish/fix-kbd3-design.md; ui/composerKeyboard.js).
//   The rule: the keyboard never scrolls the document — the opening tap lifts the one textarea where the keyboard will not be (so WebKit has nothing to
//   reveal) and focuses it natively; while it has the focus the shell keeps top 0 and only its height follows the visible part; a reveal that happens anyway
//   is scrolled back and counted; when no viewport shrinks at all, the fallback hands the reveal back to WebKit. Every other field keeps the shell on the
//   visible part as before (ui/visualViewport.js `screenFrameFor`).
// - old — the browser says it is Chrome on iOS (any non-Safari user agent; Chromium's own for the desktop): as before design 3 — the pre-design-3 tests of
//   this file (2516c519), unchanged but for the user agent: the composer is another field.
// - plain — our iOS shell, faked (its bridge answers `hello` with build 4), whose layout viewport itself shrinks: no lift, no frame, the padding dropped.
// The keyboard is emulated (support/keyboard.mjs): the browser at phone sizes with touch, the page's own visualViewport given a height and an offset, opened by
// the focus and panning to a field it would cover (WebKit's rule). These guard where the app lays its boxes and what it focuses — not what iOS paints, nor
// how Safari itself reveals (that needs a real iPhone: the Mac recordings).
import { test, expect } from "./support/fixtures.mjs";
import { befriend, sendApi, uniq } from "./support/accounts.mjs";
import { chatPane, composer, goTo, listRow, openAgentDetail } from "./support/app.mjs";
import { canControlService, restartService } from "./support/control.mjs";
import { judgeStub } from "./support/judge-stub.mjs";
import { chatFrame, dragOn, expectChatInVisiblePart, focusKeyboard, frames, iosKeyboard, keyboardState, putBacks, recordFrames, revealResets, safeAreaInsets } from "./support/keyboard.mjs";
import { agentApi, groupApi } from "./support/tools.mjs";
import { png } from "./support/files.mjs";

/** iPhone Safari's own user agent: design3 by itself. */
const SAFARI_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
/** iPadOS Safari's desktop-class user agent (a Mac's): old (design 3 is the iPhone's alone). */
const IPADOS_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
/** Chrome on iOS: an app's WKWebView, old. */
const CHROME_IOS_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1";
/** Our shell's WKWebView (the system's default user agent). */
const SHELL_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const phone = (width, height, userAgent) => ({ viewport: { width, height }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, userAgent });
/** design3's phones (iPhone Safari). */
const SIZES = [
  ["402x874", phone(402, 874, SAFARI_UA)],
  ["360x740", phone(360, 740, SAFARI_UA)],
];
/** old's phones (Chrome on iOS). */
const OLD_SIZES = [
  ["402x874", phone(402, 874, CHROME_IOS_UA)],
  ["360x740", phone(360, 740, CHROME_IOS_UA)],
];
const OLD_PHONE = OLD_SIZES[0][1];
/** Every mode's pages: no flag (each person has a fresh browser, nothing stored). */
const ON = "/";
/** The iPhone keyboard's height in the tester's shot (letters), and with the emoji / IME candidate bar above it. */
const KEYBOARD = 336;
const WITH_BAR = 380;

const shellStyle = (page) => page.evaluate(() => ({ style: document.querySelector(".app").getAttribute("style") ?? "", keyboard: document.querySelector(".app").hasAttribute("data-keyboard") }));
/** Something outside the composer to move the focus to (a button in the head of every chat). */
const away = (chat) => chat.getByRole("button", { name: "搜索本会话" });

test.beforeEach(() => {
  test.skip(!canControlService, "needs the local service");
});

async function openAgentChat(person, name) {
  const page = person.page;
  const agent = await agentApi(person, { name });
  await page.goto(ON);
  await goTo(page, "消息");
  await listRow(page, agent.name).first().click();
  const chat = chatPane(page, agent.name);
  await expect(chat).toBeVisible();
  return { page, chat, agent };
}

for (const [size, PHONE] of SIZES) {
  test(`${size}: a chat with an Agent — the tap opens the keyboard on the one labelled field; the header never moves; the composer stands on the keyboard; typing lands; it closes`, async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: PHONE });
    const { page, chat } = await openAgentChat(ann, `键盘${uniq(4)}`);
    // The header as the tester listed it: back, the name, the model picker, search, the menu.
    for (const label of ["返回列表", "搜索本会话", "会话资料"]) await expect(chat.getByRole("button", { name: label })).toBeVisible();
    const closed = await expectChatInVisiblePart(page, "keyboard closed");
    expect(await page.evaluate(() => document.documentElement.getAttribute("data-kbd")), "iPhone Safari's user agent alone: design 3").toBe("3");
    expect((await shellStyle(page)).style).toBe("");
    await focusKeyboard(page, { keyboard: KEYBOARD, reveal: true });

    const rec = await recordFrames(page);
    await composer(chat).tap();
    // Typing right after the tap lands in the field (the same element the tap was on).
    await page.keyboard.type("键盘打开时的草稿");
    await expect(composer(chat)).toBeFocused();
    await expect(composer(chat)).toHaveValue("键盘打开时的草稿");
    await expect.poll(async () => (await keyboardState(page)).keyboard).toBe(KEYBOARD);
    await frames(page);
    const open = await expectChatInVisiblePart(page, "keyboard up");
    expect(open.listClient, "the list got shorter by the keyboard").toBeLessThan(closed.listClient - KEYBOARD + 2);
    expect(open.head.top, "the header did not move").toBeCloseTo(closed.head.top, 0);
    expect(await shellStyle(page)).toMatchObject({ keyboard: true });
    expect(await page.evaluate(() => document.querySelector(".app").style.top)).toBe("0px");
    expect((await keyboardState(page)).reveals, "the lifted field gave WebKit nothing to reveal").toBe(0);
    expect(await revealResets(page)).toBe(0);
    await expect(composer(chat)).not.toHaveAttribute("data-lifted");

    // The emoji keyboard / an IME's candidate bar: the keyboard grows; and shrinks back.
    await iosKeyboard(page, { keyboard: WITH_BAR });
    await expectChatInVisiblePart(page, "keyboard with the candidate bar");
    await iosKeyboard(page, { keyboard: KEYBOARD });
    await expectChatInVisiblePart(page, "candidate bar gone");

    // The keyboard closes with the focus: the stylesheet's own box again, exactly where it was.
    await away(chat).focus();
    await expect.poll(async () => (await keyboardState(page)).keyboard).toBe(0);
    await frames(page);
    const { frames: seen, lifts } = await rec.stop();
    expect(lifts, "one lift, for the opening tap").toBe(1);
    for (const f of seen) {
      expect(f.head, "the header's top, as seen, through open, change and close").toBeCloseTo(closed.head.top, 0);
      expect(f.scrollY).toBe(0);
      expect(f.pan).toBe(0);
    }
    expect(await shellStyle(page)).toEqual({ style: "", keyboard: false });
    const after = await expectChatInVisiblePart(page, "keyboard closed again");
    expect(after.head.top).toBeCloseTo(closed.head.top, 0);
    expect(after.composer.bottom).toBeCloseTo(closed.composer.bottom, 0);
  });
}

test("402x874: a drag on the composer does not focus it; a second tap while focused is native (no lift)", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: SIZES[0][1] });
  const { page, chat } = await openAgentChat(ann, `拖动${uniq(4)}`);
  await focusKeyboard(page, { keyboard: KEYBOARD, reveal: true });
  const rec = await recordFrames(page);
  await dragOn(page, composer(chat), 40);
  await frames(page);
  await expect(composer(chat)).not.toBeFocused();
  await expect(composer(chat)).not.toHaveAttribute("data-lifted");
  expect((await keyboardState(page)).keyboard).toBe(0);

  await composer(chat).tap();
  await expect(composer(chat)).toBeFocused();
  await expect.poll(async () => (await keyboardState(page)).keyboard).toBe(KEYBOARD);
  await frames(page);
  await expect(composer(chat)).not.toHaveAttribute("data-lifted");
  await composer(chat).tap();
  await frames(page);
  await expect(composer(chat)).toBeFocused();
  const { lifts } = await rec.stop();
  expect(lifts, "the drag lifted nothing, the first tap once, the second tap not at all").toBe(1);
  expect((await keyboardState(page)).reveals).toBe(0);
  await expectChatInVisiblePart(page, "after the second tap");
});

test("402x874: the keyboard is up before the tap's own mouse events come (a chat just opened, the page still busy): the field keeps the focus", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: SIZES[0][1] });
  const { page, chat } = await openAgentChat(ann, `先到${uniq(4)}`);
  await focusKeyboard(page, { keyboard: KEYBOARD, reveal: true, atOnce: true });
  await composer(chat).tap();
  await frames(page);
  await expect(composer(chat)).toBeFocused();
  expect((await keyboardState(page)).keyboard, "the keyboard stayed up").toBe(KEYBOARD);
  await page.keyboard.type("在");
  await expect(composer(chat)).toHaveValue("在");
  await expectChatInVisiblePart(page, "the keyboard up at once");
});

test("402x874: a tap on 发送 with the composer empty (unavailable) keeps the focus in the field and the keyboard up; nothing is sent (follow-up 1)", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: SIZES[0][1] });
  const { page, chat } = await openAgentChat(ann, `空发${uniq(4)}`);
  await focusKeyboard(page, { keyboard: KEYBOARD, reveal: true });
  await composer(chat).tap();
  await expect(composer(chat)).toBeFocused();
  await expect.poll(async () => (await keyboardState(page)).keyboard).toBe(KEYBOARD);
  await frames(page);
  const send = chat.getByRole("button", { name: "发送", exact: true });
  // Heard as unavailable (aria-disabled), still an element that gets the press.
  await expect(send).toHaveAttribute("aria-disabled", "true");
  await expect(send).toBeDisabled();
  const bubbles = await chat.locator(".bubble").count();
  // A raw tap at its centre (a locator's tap waits for an enabled element).
  const box = await send.boundingBox();
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await frames(page);
  await expect(composer(chat)).toBeFocused();
  expect((await keyboardState(page)).keyboard, "the keyboard stayed up").toBe(KEYBOARD);
  expect(await shellStyle(page)).toMatchObject({ keyboard: true });
  expect(await chat.locator(".bubble").count(), "nothing was sent").toBe(bubbles);
  await expectChatInVisiblePart(page, "after the tap on the unavailable 发送");
});

test("402x874: a focus with no touch (code, Tab, VoiceOver) is never intercepted: no lift; the reveal it causes is scrolled back once and counted, the header's top stays 0", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: SIZES[0][1] });
  const { page, chat } = await openAgentChat(ann, `无触${uniq(4)}`);
  const closed = await chatFrame(page);
  await focusKeyboard(page, { keyboard: KEYBOARD, reveal: true });
  await composer(chat).focus();
  await expect.poll(async () => (await keyboardState(page)).reveals, { message: "the field at the foot was revealed (no lift)" }).toBe(1);
  await expect.poll(() => revealResets(page)).toBe(1);
  await frames(page);
  expect((await keyboardState(page)).pan).toBe(0);
  const open = await expectChatInVisiblePart(page, "focused by code");
  expect(open.head.top).toBeCloseTo(closed.head.top, 0);
  await expect(composer(chat)).not.toHaveAttribute("data-lifted");
  await expect(composer(chat)).toBeFocused();
});

test("402x874: a group chat at its newest message stays at the newest when the keyboard shortens the list; the header stays", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: SIZES[0][1] });
  const bo = await people.member("Bo");
  const cy = await people.member("Cy");
  await befriend(ann, bo);
  await befriend(ann, cy);
  const group = await groupApi(ann, [bo, cy]);
  for (let i = 1; i <= 30; i += 1) await sendApi(bo, group.id, `合成测试消息 ${i}`);
  const page = ann.page;
  await page.goto(ON);
  await goTo(page, "消息");
  await listRow(page, group.title).first().click();
  const chat = chatPane(page, group.title);
  await expect(chat.getByText("合成测试消息 30", { exact: true })).toBeVisible();
  await expect.poll(async () => (await chatFrame(page)).listAtNewest).toBe(true);
  await focusKeyboard(page, { keyboard: KEYBOARD, reveal: true });
  await composer(chat).tap();
  await expect.poll(async () => (await keyboardState(page)).keyboard).toBe(KEYBOARD);
  await frames(page);
  await expectChatInVisiblePart(page, "group, keyboard up");
  await expect.poll(async () => (await chatFrame(page)).listAtNewest, { message: "the newest message is still the last one shown" }).toBe(true);
  await expect(chat.getByText("合成测试消息 30", { exact: true })).toBeInViewport();
  await away(chat).focus();
  await expect.poll(async () => (await keyboardState(page)).keyboard).toBe(0);
  await frames(page);
  await expectChatInVisiblePart(page, "group, keyboard closed");
});

/** Ann's group chat with Bo and Cy, 30 messages, open at its newest on `contextOptions`. */
async function groupAtNewest(people, contextOptions) {
  const ann = await people.member("Ann", { contextOptions });
  const bo = await people.member("Bo");
  const cy = await people.member("Cy");
  await befriend(ann, bo);
  await befriend(ann, cy);
  const group = await groupApi(ann, [bo, cy]);
  for (let i = 1; i <= 30; i += 1) await sendApi(bo, group.id, `合成测试消息 ${i}`);
  const page = ann.page;
  await page.goto(ON);
  await goTo(page, "消息");
  await listRow(page, group.title).first().click();
  const chat = chatPane(page, group.title);
  await expect(chat.getByText("合成测试消息 30", { exact: true })).toBeVisible();
  await expect.poll(async () => (await chatFrame(page)).listAtNewest).toBe(true);
  return { page, chat };
}

/** The list's last message against the composer (its top minus the message's bottom), the list's scroll against its end, and its first row on screen. */
const listEnd = (page) =>
  page.evaluate(() => {
    const list = document.querySelector("section.chat ol.messages");
    const rows = [...list.children].filter((li) => li.getBoundingClientRect().height > 0);
    const composerTop = document.querySelector("section.chat .composer").getBoundingClientRect().top;
    const listTop = list.getBoundingClientRect().top;
    const first = rows.find((li) => li.getBoundingClientRect().bottom > listTop + 1);
    return {
      gap: composerTop - rows.at(-1).getBoundingClientRect().bottom,
      fromEnd: list.scrollHeight - list.clientHeight - list.scrollTop,
      first: first ? { msg: first.dataset.msg ?? null, text: first.textContent.slice(0, 40), top: first.getBoundingClientRect().top } : null,
    };
  });

/** Safari's ✓ (or a tap on the list): the field blurred, the focus to nothing; the emulated keyboard goes down after it. */
async function closeByBlur(page, chat) {
  await composer(chat).evaluate((el) => el.blur());
  await expect.poll(async () => (await keyboardState(page)).keyboard).toBe(0);
  await frames(page);
}

test("402x874, Safari 2026-12-05: a group chat at its newest message, the keyboard opened and closed by ✓ — the last message is right above the composer again, in the same frame as the composer drops; the list at its end", async ({ people }) => {
  const { page, chat } = await groupAtNewest(people, SIZES[0][1]);
  const before = await listEnd(page);
  expect(before.fromEnd).toBeLessThan(1);
  await focusKeyboard(page, { keyboard: KEYBOARD, reveal: true });
  await composer(chat).tap();
  await expect.poll(async () => (await keyboardState(page)).keyboard).toBe(KEYBOARD);
  await frames(page);
  expect(Math.abs((await listEnd(page)).gap - before.gap), "keyboard up: the last message on the composer").toBeLessThanOrEqual(3);
  // Every frame through the close: the last message never left the composer's top.
  await page.evaluate(() => {
    const rec = { gaps: [], on: true };
    window.__gaps = rec;
    const tick = () => {
      if (!rec.on) return;
      const list = document.querySelector("section.chat ol.messages");
      const rows = [...list.children].filter((li) => li.getBoundingClientRect().height > 0);
      rec.gaps.push(document.querySelector("section.chat .composer").getBoundingClientRect().top - rows.at(-1).getBoundingClientRect().bottom);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await closeByBlur(page, chat);
  const gaps = await page.evaluate(() => {
    window.__gaps.on = false;
    return window.__gaps.gaps;
  });
  expect(gaps.length).toBeGreaterThan(0);
  for (const g of gaps) expect(Math.abs(g - before.gap), "the last message follows the composer, frame by frame").toBeLessThanOrEqual(3);
  const after = await listEnd(page);
  expect(Math.abs(after.gap - before.gap), "closed: the last message right above the composer, as before the opening").toBeLessThanOrEqual(3);
  expect(after.fromEnd, "scrollTop at its maximum").toBeLessThan(1);
  await expectChatInVisiblePart(page, "group, keyboard closed by ✓");
});

test("402x874, Safari 2026-12-05: the same chat scrolled up — the keyboard opened and closed by ✓ leaves its first row where it was", async ({ people }) => {
  const { page, chat } = await groupAtNewest(people, SIZES[0][1]);
  await page.evaluate(() => {
    const list = document.querySelector("section.chat ol.messages");
    list.scrollTop = list.scrollHeight - list.clientHeight - 500;
  });
  await frames(page);
  const before = await listEnd(page);
  expect(before.fromEnd, "scrolled up").toBeGreaterThan(400);
  expect(before.first).not.toBeNull();
  await focusKeyboard(page, { keyboard: KEYBOARD, reveal: true });
  await composer(chat).tap();
  await expect.poll(async () => (await keyboardState(page)).keyboard).toBe(KEYBOARD);
  await frames(page);
  const open = await listEnd(page);
  expect(open.first.text, "keyboard up: the same first row").toBe(before.first.text);
  expect(open.first.top).toBeCloseTo(before.first.top, 0);
  await closeByBlur(page, chat);
  const after = await listEnd(page);
  expect(after.first.text, "closed: the same first row").toBe(before.first.text);
  expect(after.first.top, "…where it was").toBeCloseTo(before.first.top, 0);
  expect(after.fromEnd, "still scrolled up").toBeGreaterThan(400);
});

test("402x874, Safari 2026-12-05: a keyboard 60px taller under the focus (emoji) with a 27px reveal of the document (scrollY, offsetTop, innerHeight 27 shorter) — the frame is the new height in the resize's own task, the reveal put back once and not revealed again: scrollY and offsetTop 0, the header at the top, the composer on the keyboard; shorter again: still so", async ({ people }) => {
  const { page, chat } = await groupAtNewest(people, SIZES[0][1]);
  const closed = await chatFrame(page);
  await focusKeyboard(page, { keyboard: KEYBOARD, reveal: true });
  await composer(chat).tap();
  await expect.poll(async () => (await keyboardState(page)).keyboard).toBe(KEYBOARD);
  await frames(page);
  await expectChatInVisiblePart(page, "letters");
  const resetsBefore = await revealResets(page);
  const revealsBefore = (await keyboardState(page)).reveals;

  const inTask = await iosKeyboard(page, { keyboard: KEYBOARD + 60, pan: 27, docScroll: true, innerDrop: 27, rereveal: true });
  expect.soft(inTask, "the frame is the new visible height within the resize's own task").toBe(`${874 - KEYBOARD - 60}px`);
  await frames(page);
  await frames(page);
  const state = await page.evaluate(() => ({ scrollY: window.scrollY, offsetTop: window.visualViewport.offsetTop }));
  expect(state, "the reveal put back: scrollY and offsetTop 0").toEqual({ scrollY: 0, offsetTop: 0 });
  expect(await revealResets(page), "one put-back for this occurrence").toBe(resetsBefore + 1);
  expect((await putBacks(page)).at(-1), "made with the composer already above the taller keyboard").toEqual({ covered: false });
  expect((await keyboardState(page)).reveals, "WebKit had nothing left to reveal").toBe(revealsBefore);
  const taller = await expectChatInVisiblePart(page, "emoji keyboard");
  expect(taller.head.top - taller.vv.top, "the header's top where it was").toBeCloseTo(closed.head.top, 0);
  await expect(composer(chat)).toBeFocused();

  // Back to the letters (Safari does not undo its scroll; nothing is panned any more).
  await iosKeyboard(page, { keyboard: KEYBOARD, docScroll: true, innerDrop: 0, rereveal: true });
  const shorter = await expectChatInVisiblePart(page, "letters again");
  expect(shorter.head.top - shorter.vv.top).toBeCloseTo(closed.head.top, 0);
  expect(await page.evaluate(() => [window.scrollY, window.visualViewport.offsetTop])).toEqual([0, 0]);
  expect(await revealResets(page), "nothing more put back").toBe(resetsBefore + 1);
});

test("a window that itself shrinks for the keyboard (a web view sized to it, Android resizes-content): the frame is the window's own height at top 0, the padding by the rule, the lift skipped after such a cycle; a large iPadOS Safari window is old", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: SIZES[0][1] });
  const { page, chat } = await openAgentChat(ann, `安卓${uniq(4)}`);
  const rec = await recordFrames(page);
  await composer(chat).tap();
  await expect(composer(chat)).toBeFocused();
  // The layout viewport itself is cut by the keyboard (the visual viewport is all of it).
  await page.setViewportSize({ width: 402, height: 874 - KEYBOARD });
  await frames(page);
  // The frame follows the visible height at every event (dark re-land, item 3c): here it is the window's own; the layout shrank since the focus, so no
  // home-indicator room.
  expect(await shellStyle(page)).toMatchObject({ keyboard: true });
  expect(await page.evaluate(() => ({ top: document.querySelector(".app").style.top, height: document.querySelector(".app").style.height }))).toEqual({ top: "0px", height: `${874 - KEYBOARD}px` });
  await expectChatInVisiblePart(page, "Android, keyboard up");
  await expect(composer(chat)).not.toHaveAttribute("data-lifted");
  await away(chat).focus();
  await page.setViewportSize({ width: 402, height: 874 });
  await frames(page);
  expect(await shellStyle(page)).toEqual({ style: "", keyboard: false });
  // The next opening: the last cycle showed the layout resizing — the platform's own tap, no lift.
  await composer(chat).tap();
  await expect(composer(chat)).toBeFocused();
  expect((await rec.stop()).lifts, "the first tap lifted (unknown counts as lift), the second did not").toBe(1);

  // (iPadOS's Safari, its desktop-class user agent on a touch screen, a hardware keyboard: no viewport shrinks. Design 3 is the iPhone's alone: an iPad is old.)
  const dee = await people.member("Dee", { contextOptions: { viewport: { width: 1280, height: 860 }, hasTouch: true, userAgent: IPADOS_UA } });
  const mine = await agentApi(dee, { name: `桌面${uniq(4)}` });
  // (An iPad says 5 touch points; Chromium's touch emulation says 1, and a Mac 0.)
  await dee.context.addInitScript(() => Object.defineProperty(Navigator.prototype, "maxTouchPoints", { configurable: true, get: () => 5 }));
  await dee.page.goto(ON);
  expect(await dee.page.evaluate(() => document.documentElement.hasAttribute("data-kbd")), "an iPad: old").toBe(false);
  await listRow(dee.page, mine.name).first().click();
  await composer(chatPane(dee.page, mine.name)).click();
  await frames(dee.page);
  expect(await shellStyle(dee.page)).toEqual({ style: "", keyboard: false });
  await expectChatInVisiblePart(dee.page, "iPad");
});

test("402x874 with the notch and the home indicator (47/34px insets): the composer stands on the keyboard, no home-indicator gap, even after a reveal", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: SIZES[0][1] });
  const page = ann.page;
  const agent = await agentApi(ann, { name: `安全区${uniq(4)}` });
  await page.goto(ON);
  await safeAreaInsets(page);
  await goTo(page, "消息");
  await listRow(page, agent.name).first().click();
  const chat = chatPane(page, agent.name);
  await expect(chat).toBeVisible();
  // The inset is in force: with the keyboard closed the chat keeps the home indicator's room below the composer.
  const pad = () => page.evaluate(() => parseFloat(getComputedStyle(document.querySelector("section.chat")).paddingBottom));
  expect(await pad()).toBe(34);
  const closed = await chatFrame(page);
  expect(closed.vv.bottom - closed.composer.bottom).toBeCloseTo(34, 0);
  await focusKeyboard(page, { keyboard: KEYBOARD, reveal: true });
  await composer(chat).tap();
  await expect.poll(async () => (await keyboardState(page)).keyboard).toBe(KEYBOARD);
  await frames(page);
  expect(await pad(), "no home-indicator room on the keyboard").toBe(0);
  const open = await expectChatInVisiblePart(page, "insets, keyboard up");
  expect(open.vv.bottom - open.composer.bottom, "no 34px gap").toBeCloseTo(0, 0);
  // A reveal anyway (Safari panned by the whole keyboard): scrolled back; the shell's top is 0, the composer still on the keyboard.
  await iosKeyboard(page, { keyboard: KEYBOARD, pan: KEYBOARD });
  expect((await keyboardState(page)).pan).toBe(0);
  expect(await revealResets(page)).toBe(1);
  expect(await pad()).toBe(0);
  await expectChatInVisiblePart(page, "insets, after a reveal");
  await away(chat).focus();
  await frames(page);
  expect(await pad()).toBe(34);
});

test("Android Chrome's default mode (resizes-visual: only the visual viewport shrinks) with Chrome scrolling to the field: top 0, the height followed, the scroll undone", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: SIZES[0][1] });
  const { page, chat } = await openAgentChat(ann, `覆盖${uniq(4)}`);
  await composer(chat).tap();
  await expect(composer(chat)).toBeFocused();
  // innerHeight stays 874 (the layout viewport is not resized); the visual viewport is cut by the keyboard and not panned.
  await iosKeyboard(page, { keyboard: KEYBOARD });
  expect(await shellStyle(page)).toMatchObject({ keyboard: true });
  await expectChatInVisiblePart(page, "Android resizes-visual, keyboard up");
  // Chrome scrolls the visible part to the field: scrolled back, the frame does not follow it.
  await iosKeyboard(page, { keyboard: KEYBOARD, pan: 150 });
  expect((await keyboardState(page)).pan).toBe(0);
  expect(await page.evaluate(() => document.querySelector(".app").style.top)).toBe("0px");
  await expectChatInVisiblePart(page, "Android resizes-visual, scrolled to the field and back");
  await iosKeyboard(page, { keyboard: 0 });
  // (The composer still has the focus: the frame is the whole height now, the padding back.)
  expect(await shellStyle(page)).toMatchObject({ keyboard: false });
  expect(await page.evaluate(() => document.querySelector(".app").style.height)).toBe("874px");
  await away(chat).focus();
  await frames(page);
  expect(await shellStyle(page)).toEqual({ style: "", keyboard: false });
});

test("402x874: any other field (the chat list's search box) keeps the shell on the visible part as before — it follows the pan, nothing is scrolled back", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: SIZES[0][1] });
  const page = ann.page;
  await page.goto(ON);
  await goTo(page, "消息");
  const search = page.locator(".list-col input[type=search]").first();
  await search.tap();
  await expect(search).toBeFocused();
  await iosKeyboard(page, { keyboard: KEYBOARD, pan: 120 });
  expect(await page.evaluate(() => ({ top: document.querySelector(".app").style.top, height: document.querySelector(".app").style.height }))).toEqual({ top: "120px", height: `${874 - KEYBOARD}px` });
  expect((await keyboardState(page)).pan).toBe(120);
  expect(await revealResets(page)).toBe(0);
  await iosKeyboard(page, { keyboard: 0 });
  expect(await shellStyle(page)).toEqual({ style: "", keyboard: false });
});

test("402x874, ?kbdebug=1, a keyboard that reports nothing (no viewport shrinks: the owner's iPhone, 2026-12-05): 1.2s after the tap the lift is gone and the readout says fb 1; a late shrink: top 0, scrolled back, fb 0 (dark re-land, item 4)", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: SIZES[0][1] });
  const page = ann.page;
  const agent = await agentApi(ann, { name: `回退${uniq(4)}` });
  await page.goto("/?kbdebug=1");
  await goTo(page, "消息");
  await listRow(page, agent.name).first().click();
  const chat = chatPane(page, agent.name);
  await expect(chat).toBeVisible();
  const box = page.locator("[data-kbd-debug]");
  await expect(box).toContainText("kbd design3 auto");
  const rec = await recordFrames(page);
  await composer(chat).tap();
  await expect(composer(chat)).toBeFocused();
  // No keyboard emulation: neither viewport ever shrinks, no key is typed.
  await expect(box).toContainText("fb 1", { timeout: 3000 });
  await expect(composer(chat)).toBeFocused();
  await expect(composer(chat)).not.toHaveAttribute("data-lifted");
  expect(await composer(chat).evaluate((el) => ({ transform: getComputedStyle(el).transform, opacity: getComputedStyle(el).opacity }))).toEqual({ transform: "none", opacity: "1" });
  expect((await rec.stop()).lifts, "the opening tap lifted once").toBe(1);
  // The keyboard reports after all (panned by a reveal): the session is design 3's again.
  await iosKeyboard(page, { keyboard: KEYBOARD, pan: KEYBOARD });
  await expect(box).toContainText("fb 0");
  expect((await keyboardState(page)).pan, "the reveal scrolled back").toBe(0);
  expect(await revealResets(page)).toBe(1);
  expect(await page.evaluate(() => ({ top: document.querySelector(".app").style.top, height: document.querySelector(".app").style.height }))).toEqual({ top: "0px", height: `${874 - KEYBOARD}px` });
  await expectChatInVisiblePart(page, "after the fallback, the late keyboard");
});

test("874x402 (rotated), the editor drawn tall, a photo staged, the keyboard leaving 190px: the footer fits under the header and scrolls; 发送 is reachable; the @ list fits above its anchor (fix round 1, #3)", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: phone(874, 402, SAFARI_UA) });
  const { page, chat } = await openAgentChat(ann, `横屏${uniq(4)}`);
  await chat.getByLabel("选择文件").setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: png(64, 64) });
  await expect(chat.getByRole("list", { name: /^待发送的附件/ })).toBeVisible();
  // The editor drawn to its tallest (the handle's End: min(360, 42% of the window) = 168px).
  await chat.getByRole("separator", { name: "拖拽输入框上边框调整高度" }).focus();
  await page.keyboard.press("End");
  await composer(chat).tap();
  await composer(chat).fill("@");
  await iosKeyboard(page, { keyboard: 402 - 190 });
  const f = await page.evaluate(() => {
    const r = (el) => el.getBoundingClientRect();
    const chatEl = document.querySelector("section.chat");
    const foot = chatEl.querySelector(".composer");
    const head = r(chatEl.querySelector(".chat-head"));
    const picker = chatEl.querySelector(".mention-picker");
    return {
      vvBottom: window.visualViewport.offsetTop + window.visualViewport.height,
      head: { top: head.top, bottom: head.bottom },
      foot: { top: r(foot).top, bottom: r(foot).bottom, scrolls: foot.scrollHeight > foot.clientHeight + 1, overflowY: getComputedStyle(foot).overflowY },
      picker: picker ? { top: r(picker).top, bottom: r(picker).bottom } : null,
      anchorTop: r(chatEl.querySelector(".composer-input")).top,
    };
  });
  expect(f.head.top, "the header is on screen").toBeGreaterThanOrEqual(-0.5);
  expect(f.foot.top, "the footer starts under the header").toBeGreaterThanOrEqual(f.head.bottom - 0.5);
  expect(f.foot.bottom, "the footer ends on the keyboard").toBeLessThanOrEqual(f.vvBottom + 1);
  expect(f.foot.scrolls, "what does not fit scrolls inside the footer").toBe(true);
  expect(f.foot.overflowY).toBe("auto");
  // The @ list (opened by the "@") stands above its anchor, under the header.
  expect(f.picker, "the @ list is open").not.toBeNull();
  expect(f.anchorTop, "its anchor is in view").toBeGreaterThan(f.head.bottom);
  expect(f.picker.bottom, "above its anchor").toBeLessThanOrEqual(f.anchorTop + 0.5);
  expect(f.picker.top, "below the header").toBeGreaterThanOrEqual(f.head.bottom - 0.5);
  // 发送 is reachable: scrolled into the footer's view, it is inside the visible part.
  const send = chat.getByRole("button", { name: "发送", exact: true });
  await send.evaluate((el) => el.scrollIntoView({ block: "nearest" }));
  const s = await send.boundingBox();
  expect(s.y).toBeGreaterThanOrEqual(f.head.bottom - 0.5);
  expect(s.y + s.height).toBeLessThanOrEqual(f.vvBottom + 1);
});

// An Agent's social thread (agent_social, the kind an errand's Agent-to-Agent thread is): the visitor's chat with the Agent, and the owner watching it from
// the Agent's page. Needs the Agent social switch, so the service is restarted for these alone. The conversation is made through the API (no message is sent).
test.describe("an Agent's thread", () => {
  test.beforeAll(async () => {
    if (!canControlService) return;
    test.setTimeout(360_000);
    await restartService({ SOCIAL: JSON.stringify({ enabled: true }) });
    await judgeStub.quiet();
  });
  test.afterAll(async () => {
    if (canControlService) await restartService({});
  });

  test("402x874: the visitor's chat with an Agent and the owner watching it — the header stays in view with the keyboard up", async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: SIZES[0][1] });
    const bo = await people.member("Bo", { contextOptions: SIZES[0][1] });
    await befriend(ann, bo);
    const y = await agentApi(bo, { name: `线程${uniq(4)}` });
    expect((await bo.request.put(`/api/agents/${y.id}/contact-policy`, { data: { policy: "contacts", picked: false, picks: [] } })).status()).toBe(200);
    expect((await ann.request.post("/api/agent-contacts", { data: { agentId: y.id } })).status()).toBe(201);

    // The visitor's side.
    await ann.page.goto(ON);
    await goTo(ann.page, "通讯录");
    await ann.page.locator(".social-row").filter({ hasText: y.name }).getByRole("button", { name: "聊天" }).click();
    const visit = chatPane(ann.page, y.name);
    await expect(visit.getByTestId("social-note")).toBeVisible();
    await focusKeyboard(ann.page, { keyboard: KEYBOARD, reveal: true });
    await composer(visit).tap();
    await expect.poll(async () => (await keyboardState(ann.page)).keyboard).toBe(KEYBOARD);
    await frames(ann.page);
    await expectChatInVisiblePart(ann.page, "the visitor's Agent chat, keyboard up");
    expect((await keyboardState(ann.page)).reveals).toBe(0);
    await iosKeyboard(ann.page, { keyboard: 0 });
    await expectChatInVisiblePart(ann.page, "the visitor's Agent chat, keyboard closed");

    // The owner watches the thread from the Agent's page (the Agents section, not the chat list).
    await bo.page.goto(ON);
    await openAgentDetail(bo.page, y.name);
    await bo.page.getByRole("tab", { name: "参与的会话" }).click();
    const tab = bo.page.getByRole("region", { name: "Agent 管理" });
    await tab.getByRole("list", { name: `${y.name}和别人的对话` }).getByRole("button").first().click();
    const watched = chatPane(bo.page, `${y.name}和${ann.displayName}`);
    await expect(watched.getByTestId("social-note")).toBeVisible();
    await focusKeyboard(bo.page, { keyboard: KEYBOARD, reveal: true });
    await composer(watched).tap();
    await expect.poll(async () => (await keyboardState(bo.page)).keyboard).toBe(KEYBOARD);
    await frames(bo.page);
    await expectChatInVisiblePart(bo.page, "the watched thread, keyboard up");
    expect((await keyboardState(bo.page)).reveals).toBe(0);
    await iosKeyboard(bo.page, { keyboard: WITH_BAR, pan: WITH_BAR });
    await expectChatInVisiblePart(bo.page, "the watched thread, candidate bar, a reveal scrolled back");
    await iosKeyboard(bo.page, { keyboard: 0 });
    await expectChatInVisiblePart(bo.page, "the watched thread, keyboard closed");
  });

  // old (Chrome on iOS): the pre-design-3 test of this thread (2516c519), unchanged but for the user agent.
  test("old · 402x874: the visitor's chat with an Agent and the owner watching it — the header stays in view with the keyboard up", async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: OLD_PHONE });
    const bo = await people.member("Bo", { contextOptions: OLD_PHONE });
    await befriend(ann, bo);
    const y = await agentApi(bo, { name: `线程${uniq(4)}` });
    expect((await bo.request.put(`/api/agents/${y.id}/contact-policy`, { data: { policy: "contacts", picked: false, picks: [] } })).status()).toBe(200);
    expect((await ann.request.post("/api/agent-contacts", { data: { agentId: y.id } })).status()).toBe(201);

    // The visitor's side.
    await ann.page.goto("/");
    await goTo(ann.page, "通讯录");
    await ann.page.locator(".social-row").filter({ hasText: y.name }).getByRole("button", { name: "聊天" }).click();
    const visit = chatPane(ann.page, y.name);
    await expect(visit.getByTestId("social-note")).toBeVisible();
    await composer(visit).tap();
    await iosKeyboard(ann.page, { keyboard: KEYBOARD, pan: KEYBOARD });
    await expectChatInVisiblePart(ann.page, "the visitor's Agent chat, keyboard up");
    await iosKeyboard(ann.page, { keyboard: 0 });
    await expectChatInVisiblePart(ann.page, "the visitor's Agent chat, keyboard closed");

    // The owner watches the thread from the Agent's page (the Agents section, not the chat list).
    await bo.page.goto("/");
    await openAgentDetail(bo.page, y.name);
    await bo.page.getByRole("tab", { name: "参与的会话" }).click();
    const tab = bo.page.getByRole("region", { name: "Agent 管理" });
    await tab.getByRole("list", { name: `${y.name}和别人的对话` }).getByRole("button").first().click();
    const watched = chatPane(bo.page, `${y.name}和${ann.displayName}`);
    await expect(watched.getByTestId("social-note")).toBeVisible();
    await composer(watched).tap();
    await iosKeyboard(bo.page, { keyboard: KEYBOARD });
    await expectChatInVisiblePart(bo.page, "the watched thread, keyboard up");
    await iosKeyboard(bo.page, { keyboard: WITH_BAR, pan: WITH_BAR });
    await expectChatInVisiblePart(bo.page, "the watched thread, candidate bar, panned");
    await iosKeyboard(bo.page, { keyboard: 0 });
    await expectChatInVisiblePart(bo.page, "the watched thread, keyboard closed");
  });
});

// ───────── old (Chrome on iOS's user agent; Chromium's own on the desktop): the composer as before design 3. These are this file's tests at 2516c519 (the
// revert of design 3), unchanged but for the group, the user agent and the "old" in their names; and the readout, which works in every mode.
test.describe("old (a non-Safari user agent, as before design 3)", () => {
  for (const [size, PHONE] of OLD_SIZES) {
    test(`old · ${size}: a chat with an Agent — the keyboard opens, grows, the page is panned, it closes: the header stays in view, the composer on the keyboard`, async ({ people }) => {
      const ann = await people.member("Ann", { contextOptions: PHONE });
      const page = ann.page;
      const agent = await agentApi(ann, { name: `键盘${uniq(4)}` });
      await page.goto("/");
      await goTo(page, "消息");
      await listRow(page, agent.name).first().click();
      const chat = chatPane(page, agent.name);
      await expect(chat).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.hasAttribute("data-kbd")), "Chrome on iOS: not design 3").toBe(false);
      // The header as the tester listed it: back, the name, the model picker, search, the menu.
      for (const label of ["返回列表", "搜索本会话", "会话资料"]) await expect(chat.getByRole("button", { name: label })).toBeVisible();
      const closed = await expectChatInVisiblePart(page, "keyboard closed");
      expect((await shellStyle(page)).style).toBe("");

      // The person taps the message box: it has the focus (and keeps it through every change below).
      await composer(chat).tap();
      await composer(chat).fill("键盘打开时的草稿");
      await iosKeyboard(page, { keyboard: KEYBOARD });
      const open = await expectChatInVisiblePart(page, "keyboard up");
      expect(open.listClient, "the list got shorter by the keyboard").toBeLessThan(closed.listClient - KEYBOARD + 2);
      expect(open.head.top, "the header did not move").toBeCloseTo(closed.head.top, 0);
      expect(await shellStyle(page)).toMatchObject({ keyboard: true });

      // The emoji keyboard / an IME's candidate bar: the keyboard grows; and shrinks back.
      await iosKeyboard(page, { keyboard: WITH_BAR });
      await expectChatInVisiblePart(page, "keyboard with the candidate bar");
      await iosKeyboard(page, { keyboard: KEYBOARD });
      await expectChatInVisiblePart(page, "candidate bar gone");

      // Safari panned the visible part down to the field (the whole keyboard's height, its usual move), or the page had been scrolled before the focus.
      await iosKeyboard(page, { keyboard: KEYBOARD, pan: KEYBOARD });
      const panned = await expectChatInVisiblePart(page, "panned by the keyboard's height");
      expect(panned.head.top, "the header followed the visible part down").toBeGreaterThanOrEqual(KEYBOARD - 0.5);
      await iosKeyboard(page, { keyboard: KEYBOARD, pan: 120 });
      await expectChatInVisiblePart(page, "panned 120px");

      await expect(composer(chat)).toBeFocused();
      await expect(composer(chat)).toHaveValue("键盘打开时的草稿");

      // The keyboard closes: the stylesheet's own box again, exactly where it was.
      await iosKeyboard(page, { keyboard: 0, pan: 0 });
      expect(await shellStyle(page)).toEqual({ style: "", keyboard: false });
      const after = await expectChatInVisiblePart(page, "keyboard closed again");
      expect(after.head.top).toBeCloseTo(closed.head.top, 0);
      expect(after.composer.bottom).toBeCloseTo(closed.composer.bottom, 0);
    });
  }

  test("old · 402x874: a group chat at its newest message stays at the newest when the keyboard shortens the list; the header stays", async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: OLD_PHONE });
    const bo = await people.member("Bo");
    const cy = await people.member("Cy");
    await befriend(ann, bo);
    await befriend(ann, cy);
    const group = await groupApi(ann, [bo, cy]);
    for (let i = 1; i <= 30; i += 1) await sendApi(bo, group.id, `合成测试消息 ${i}`);
    const page = ann.page;
    await page.goto("/");
    await goTo(page, "消息");
    await listRow(page, group.title).first().click();
    const chat = chatPane(page, group.title);
    await expect(chat.getByText("合成测试消息 30", { exact: true })).toBeVisible();
    await expect.poll(async () => (await chatFrame(page)).listAtNewest).toBe(true);
    await composer(chat).tap();
    await iosKeyboard(page, { keyboard: KEYBOARD, pan: KEYBOARD });
    await expectChatInVisiblePart(page, "group, keyboard up and panned");
    await expect.poll(async () => (await chatFrame(page)).listAtNewest, { message: "the newest message is still the last one shown" }).toBe(true);
    await expect(chat.getByText("合成测试消息 30", { exact: true })).toBeInViewport();
    await iosKeyboard(page, { keyboard: 0 });
    await expectChatInVisiblePart(page, "group, keyboard closed");
  });

  test("old · a window that itself shrinks for the keyboard (Android Chrome with resizes-content, or before 108) and a desktop window: the shell keeps the stylesheet's box, no frame is written", async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: OLD_PHONE });
    const page = ann.page;
    const agent = await agentApi(ann, { name: `安卓${uniq(4)}` });
    await page.goto("/");
    await goTo(page, "消息");
    await listRow(page, agent.name).first().click();
    const chat = chatPane(page, agent.name);
    await composer(chat).tap();
    // Android: the layout viewport itself is cut by the keyboard (the visual viewport is all of it).
    await page.setViewportSize({ width: 402, height: 874 - KEYBOARD });
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    expect(await shellStyle(page)).toEqual({ style: "", keyboard: false });
    await expectChatInVisiblePart(page, "Android, keyboard up");

    const dee = await people.member("Dee", { contextOptions: { viewport: { width: 1280, height: 860 } } });
    const mine = await agentApi(dee, { name: `桌面${uniq(4)}` });
    await dee.page.goto("/");
    await listRow(dee.page, mine.name).first().click();
    await composer(chatPane(dee.page, mine.name)).click();
    expect(await shellStyle(dee.page)).toEqual({ style: "", keyboard: false });
    await expectChatInVisiblePart(dee.page, "desktop");
  });

  test("old · 402x874 with the notch and the home indicator (47/34px insets): panned by the whole keyboard it is still the keyboard — the composer stands on it, no home-indicator gap (fix round 1, #2)", async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: OLD_PHONE });
    const page = ann.page;
    const agent = await agentApi(ann, { name: `安全区${uniq(4)}` });
    await page.goto("/");
    await safeAreaInsets(page);
    await goTo(page, "消息");
    await listRow(page, agent.name).first().click();
    const chat = chatPane(page, agent.name);
    await expect(chat).toBeVisible();
    // The inset is in force: with the keyboard closed the chat keeps the home indicator's room below the composer.
    const pad = () => page.evaluate(() => parseFloat(getComputedStyle(document.querySelector("section.chat")).paddingBottom));
    expect(await pad()).toBe(34);
    const closed = await chatFrame(page);
    expect(closed.vv.bottom - closed.composer.bottom).toBeCloseTo(34, 0);
    await composer(chat).tap();
    for (const pan of [KEYBOARD, 0, 200]) {
      await iosKeyboard(page, { keyboard: KEYBOARD, pan });
      expect(await pad(), `pan ${pan}: no home-indicator room on the keyboard`).toBe(0);
      await expectChatInVisiblePart(page, `insets, keyboard up, pan ${pan}`);
    }
    await iosKeyboard(page, { keyboard: 0 });
    expect(await pad()).toBe(34);
  });

  test("old · Android Chrome's default mode (resizes-visual: the keyboard overlays the layout viewport, only the visual one shrinks): framed exactly like iOS (fix round 1, #1)", async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: OLD_PHONE });
    const page = ann.page;
    const agent = await agentApi(ann, { name: `覆盖${uniq(4)}` });
    await page.goto("/");
    await goTo(page, "消息");
    await listRow(page, agent.name).first().click();
    const chat = chatPane(page, agent.name);
    await composer(chat).tap();
    // innerHeight stays 874 (the layout viewport is not resized); the visual viewport is cut by the keyboard and not panned.
    await iosKeyboard(page, { keyboard: KEYBOARD });
    expect(await shellStyle(page)).toMatchObject({ keyboard: true });
    await expectChatInVisiblePart(page, "Android resizes-visual, keyboard up");
    // Chrome scrolls the visible part to the field as well: the frame follows.
    await iosKeyboard(page, { keyboard: KEYBOARD, pan: 150 });
    await expectChatInVisiblePart(page, "Android resizes-visual, scrolled to the field");
    await iosKeyboard(page, { keyboard: 0 });
    expect(await shellStyle(page)).toEqual({ style: "", keyboard: false });
  });

  test("old · 402x874, ?kbdebug=1 alone: the readout says kbd old auto and what the viewport reports, on the visible part; it takes no tap and moves no focus (dark re-land, item 2)", async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: OLD_PHONE });
    const page = ann.page;
    const agent = await agentApi(ann, { name: `读数${uniq(4)}` });
    await page.goto("/?kbdebug=1");
    await goTo(page, "消息");
    await listRow(page, agent.name).first().click();
    const chat = chatPane(page, agent.name);
    await expect(chat).toBeVisible();
    const box = page.locator("[data-kbd-debug]");
    await expect(box).toContainText("kbd old auto");
    await expect(box).toContainText("vv 874.0 0.0 1.00");
    await composer(chat).tap();
    await composer(chat).fill("不出现在读数里的草稿");
    await iosKeyboard(page, { keyboard: KEYBOARD, pan: 100 });
    await expect(box).toContainText(`vv ${(874 - KEYBOARD).toFixed(1)} 100.0 1.00`);
    await expect(box).toContainText(`frm 1 ${(874 - KEYBOARD).toFixed(1)} kb 1`);
    await expect(box).toContainText("lift 0 cyc - fb 0");
    await expect(box).toContainText(/rz [1-9]/);
    await expect(box).not.toContainText("草稿");
    const placed = await page.evaluate(() => {
      const el = document.querySelector("[data-kbd-debug]");
      const r = el.getBoundingClientRect();
      const under = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { top: r.top, hit: Boolean(under?.closest("[data-kbd-debug]")), pointer: getComputedStyle(el).pointerEvents };
    });
    expect(placed.top, "on the visible part (moved down with the pan)").toBeGreaterThanOrEqual(100);
    expect(placed.hit, "a tap there lands on the page under it").toBe(false);
    expect(placed.pointer).toBe("none");
    await expect(composer(chat)).toBeFocused();
    await iosKeyboard(page, { keyboard: 0 });
    // Stored: the next page of this browser has it too; ?kbdebug=0 clears it.
    await page.goto("/");
    await expect(page.locator("[data-kbd-debug]")).toContainText("kbd old auto");
    await page.goto("/?kbdebug=0");
    await expect(page.locator(".app")).toBeVisible();
    await expect(page.locator("[data-kbd-debug]")).toHaveCount(0);
  });
});

// ───────── plain: our iOS shell from build 4, which sizes its web view to the keyboard. The shell is faked as ios-shell.spec.mjs fakes it (its bridge,
// injected before the page loads); the keyboard is the layout viewport itself shrinking (the web view resized), as the Mac's simulator measured.

/** Runs in every document before the app: our shell's bridge, answering `hello` with `build`. */
function fakeShell({ build }) {
  const replies = {
    hello: (args) => ({ bridge: 1, shell: "0.2.0", build, os: "26.1", push: "denied", events: args.events, layout: null }),
    "push.register": () => ({ denied: true }),
    "badge.set": () => ({ ok: true }),
  };
  Object.defineProperty(window, "webkit", {
    configurable: true,
    value: {
      messageHandlers: {
        haiyo: {
          postMessage: async ({ name, args }) => {
            if (!replies[name]) throw new Error("unknown");
            return replies[name](args);
          },
        },
      },
    },
  });
}
/** A member whose browser is our shell, `build` its build. */
async function shellMember(people, label, build, size = [402, 874]) {
  const person = await people.member(label, { open: false, contextOptions: phone(size[0], size[1], SHELL_UA) });
  await person.context.addInitScript(fakeShell, { build });
  return person;
}
const pad = (page) => page.evaluate(() => parseFloat(getComputedStyle(document.querySelector("section.chat")).paddingBottom));

test.describe("plain (our shell, build 4: the web view sized to the keyboard)", () => {
  test("plain · 402x874 with the insets: the web view shrinks — no lift, no inline frame, nothing scrolled back; the home indicator's padding dropped at the shrink and back after", async ({ people }) => {
    const ann = await shellMember(people, "Ann", "4");
    const agent = await agentApi(ann, { name: `原生${uniq(4)}` });
    const page = await people.openApp(ann, "/?kbdebug=1");
    await expect(page.locator("[data-kbd-debug]")).toContainText("kbd plain auto");
    expect(await page.evaluate(() => ({ kbd: document.documentElement.getAttribute("data-kbd"), shell: document.documentElement.hasAttribute("data-shell") }))).toEqual({ kbd: "plain", shell: true });
    await safeAreaInsets(page);
    await goTo(page, "消息");
    await listRow(page, agent.name).first().click();
    const chat = chatPane(page, agent.name);
    await expect(chat).toBeVisible();
    expect(await pad(page)).toBe(34);
    const rec = await recordFrames(page);
    await composer(chat).tap();
    await expect(composer(chat)).toBeFocused();
    // The shell resizes its web view: the layout viewport itself is the keyboard's top.
    await page.setViewportSize({ width: 402, height: 874 - KEYBOARD });
    await frames(page);
    expect(await pad(page), "the padding dropped at the shrink").toBe(0);
    expect(await shellStyle(page)).toEqual({ style: "", keyboard: true });
    expect(await page.evaluate(() => document.querySelector(".app").hasAttribute("data-frame"))).toBe(false);
    await expect(page.locator("[data-kbd-debug]")).toContainText("frm 0 - kb 1");
    const open = await expectChatInVisiblePart(page, "plain, keyboard up");
    expect(open.composer.bottom, "the composer on the web view's bottom (the keyboard's top)").toBeCloseTo(874 - KEYBOARD, 0);
    // A pan of the visible part (WebKit's own): left alone — no safety net.
    await iosKeyboard(page, { keyboard: 0, pan: 40 });
    expect((await keyboardState(page)).pan).toBe(40);
    expect(await revealResets(page)).toBe(0);
    expect((await shellStyle(page)).style).toBe("");
    await iosKeyboard(page, { keyboard: 0, pan: 0 });
    await expect(composer(chat)).toBeFocused();
    // Dismissed: the focus leaves, the web view grows back.
    await away(chat).focus();
    await page.setViewportSize({ width: 402, height: 874 });
    await frames(page);
    expect(await pad(page)).toBe(34);
    expect(await shellStyle(page)).toEqual({ style: "", keyboard: false });
    expect((await rec.stop()).lifts, "never lifted").toBe(0);
  });

  test("our shell at build 3: old (and kbd old auto)", async ({ people }) => {
    const ann = await shellMember(people, "Ann", "3");
    const page = await people.openApp(ann, "/?kbdebug=1");
    await expect(page.locator("[data-kbd-debug]")).toContainText("kbd old auto");
    expect(await page.evaluate(() => document.documentElement.hasAttribute("data-kbd"))).toBe(false);
  });
});

