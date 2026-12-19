// An Agent does something at a set time (docs/design/2026-12-16-agents-that-do-work.md, step 2 as built) in a real browser against the
// real service, the model being the local stub (support/model-stub.mjs), which makes the Agent set a timer with `modelStub.callTools`.
// The decision model asked before a timer is saved is the judgement stub (support/judge-stub.mjs `timerAnswer`). The moment is brought to
// now in the suite's own database (support/db.mjs `timersDueNow`); the service's timers' worker looks every
// second in the local suite (tests/helpers/e2e-server.ts). In the owner's own chat: the line under the reply that set it, the reply that
// comes by itself with its mark 「定时」 and the fact it was given, 停掉. In a group: the owner sets it, every member sees the line and
// the reply, a member's own ask is refused to the model, and a member's 停掉 reaches the owner's page by the push.
import { test, expect } from "./support/fixtures.mjs";
import { befriend, sendApi, uniq } from "./support/accounts.mjs";
import { agentMessagesWith, chatPane, openChat, sendText } from "./support/app.mjs";
import { canControlService } from "./support/control.mjs";
import { timersDueNow } from "./support/db.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { addApi, agentApi, groupApi } from "./support/tools.mjs";

test.beforeEach(async () => {
  test.skip(!canControlService, "needs the local service, its model stub and its database");
  await modelStub.reset();
});

/** The quiet line(s) under a message. */
const lineUnder = (message) => message.locator(".timer-line");
/** Everything a recorded model call was sent, as one text. */
const sentText = (call) => JSON.stringify(call.body);
const WEEKLY = { do: "set", repeat: "weekly", weekdays: [1], time: "08:00", what: "这周的天气" };

test("in the owner's own chat: the line under the reply that set it; at the hour the Agent's own words come by themselves, marked 定时; 停掉 stops it at once", async ({ people }) => {
  const ann = await people.member("Ann");
  const agent = await agentApi(ann, { name: `朵朵${uniq(4)}` });
  const chat = await openChat(ann.page, agent.name);
  const tag = uniq(4);
  await modelStub.callTools([{ name: "timer", input: WEEKLY }]);
  await modelStub.reply(`好，下周一开始。${tag}`);
  await sendText(ann.page, agent.name, `每周一早上八点告诉我这周的天气 ${tag}`);

  const setting = agentMessagesWith(chat, `好，下周一开始。${tag}`);
  await expect(setting).toHaveCount(1);
  await expect(lineUnder(setting)).toContainText("每周一 8:00 · 这周的天气");
  await expect(lineUnder(setting).getByRole("button")).toHaveText(["改", "停掉"]);
  // What the model was answered: the real next moment, as a fact on the owner's clock (ISO, with its offset).
  const calls = await modelStub.calls();
  expect(sentText(calls.at(-1))).toMatch(/T08:00[+-]\d{2}:\d{2}/);

  // At the hour.
  const said = `早。周三有雨，带伞。${tag}`;
  await modelStub.reply(said);
  expect(await timersDueNow(agent.id)).toBe(1);
  const timed = agentMessagesWith(chat, said);
  await expect(timed).toHaveCount(1, { timeout: 20_000 });
  await expect(timed.locator(".msg-meta .tag", { hasText: "定时" })).toHaveCount(1);
  await expect(lineUnder(timed)).toContainText("每周一 8:00 · 这周的天气");
  // The model was given the owner's sentence as the fact it is, never as if the owner had just written.
  const fired = (await modelStub.calls()).at(-1);
  expect(sentText(fired)).toContain("（系统：主人在");
  expect(sentText(fired)).toContain(`每周一早上八点告诉我这周的天气 ${tag}`);

  // 停掉, under the reply it made: no question; the line there goes, the one under the reply that set it says so.
  await lineUnder(timed).getByRole("button", { name: "停掉" }).click();
  await expect(lineUnder(timed)).toHaveCount(0);
  await expect(lineUnder(setting)).toContainText("已停掉");
  await expect(ann.page.getByRole("dialog")).toHaveCount(0);
});

test("in a group: the owner's own words set it; every member sees the line and the reply; a member's ask sets nothing; a member's 停掉 reaches the owner", async ({ people }) => {
  const ann = await people.member("Ann");
  const bo = await people.member("Bo");
  // (A group is made with two others at least: Cy, who only sits there.)
  const cy = await people.member("Cy", { open: false });
  await befriend(ann, bo);
  await befriend(ann, cy);
  const agent = await agentApi(ann, { name: `团子${uniq(4)}` });
  const group = await groupApi(ann, [bo, cy]);
  await addApi(ann, group.id, agent.id);
  const tag = uniq(4);

  // The owner asks, in the group.
  await modelStub.callTools([{ name: "timer", input: { do: "set", repeat: "daily", time: "21:00", what: "提醒大家打卡" } }]);
  await modelStub.reply(`好，每晚九点。${tag}`);
  await sendApi(ann, group.id, `@${agent.handle} 每晚九点提醒大家打卡 ${tag}`);
  const boChat = await openChat(bo.page, group.title);
  const setting = agentMessagesWith(boChat, `好，每晚九点。${tag}`);
  await expect(setting).toHaveCount(1, { timeout: 20_000 });
  await expect(lineUnder(setting)).toContainText("每天 21:00（按主人时间） · 提醒大家打卡");
  await expect(lineUnder(setting)).toContainText("（本地时间）");
  // A member may stop it there, never change it.
  await expect(lineUnder(setting).getByRole("button")).toHaveText(["停掉"]);

  // A member's own ask goes to the model, and the tool answers that only the owner can: nothing is set.
  await modelStub.callTools([{ name: "timer", input: { do: "set", repeat: "daily", time: "08:00", what: "喝水" } }]);
  await modelStub.reply(`这个得我的主人来定。${tag}`);
  await sendText(bo.page, group.title, `@${agent.handle} 每天早上提醒我喝水 ${tag}`);
  const refused = agentMessagesWith(boChat, `这个得我的主人来定。${tag}`);
  await expect(refused).toHaveCount(1, { timeout: 20_000 });
  expect(sentText((await modelStub.calls()).at(-1))).toContain("owner_only");
  await expect(lineUnder(refused)).toHaveCount(0);

  // At the hour: the reply in the group, for everyone there.
  const said = `九点了，大家记得打卡。${tag}`;
  await modelStub.reply(said);
  expect(await timersDueNow(agent.id)).toBe(1);
  const timed = agentMessagesWith(boChat, said);
  await expect(timed).toHaveCount(1, { timeout: 20_000 });
  await expect(timed.locator(".msg-meta .tag", { hasText: "定时" })).toHaveCount(1);

  // Bo stops it; Ann's page says so, by the push.
  const annChat = await openChat(ann.page, group.title);
  const annSetting = agentMessagesWith(annChat, `好，每晚九点。${tag}`);
  await expect(lineUnder(annSetting).getByRole("button")).toHaveText(["改", "停掉"]);
  await lineUnder(timed).getByRole("button", { name: "停掉" }).click();
  await expect(lineUnder(timed)).toHaveCount(0);
  await expect(lineUnder(annSetting)).toContainText("已停掉");
  await expect(chatPane(ann.page, group.title)).toBeVisible();
});
