import { test, expect } from "./support/fixtures.mjs";
import { befriend, uniq } from "./support/accounts.mjs";
import { agentMessagesWith, openChat, sendText } from "./support/app.mjs";
import { canControlService, restartService } from "./support/control.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { addApi, agentApi, groupApi } from "./support/tools.mjs";

test.beforeAll(async () => {
  if (canControlService) await restartService({ CHAT_CHOICES: "on" });
});
test.afterAll(async () => {
  if (canControlService) await restartService({});
});

test("a choice is one answer under the Agent's words and typing still works", async ({ people }) => {
  test.skip(!canControlService, "needs the local service and its model stub");
  await modelStub.reset();
  const owner = await people.member("Ann");
  const agent = await agentApi(owner, { name: "向导" + uniq(4) });
  const chat = await openChat(owner.page, agent.name);
  const input = { question: "用哪种纸？", options: ["素色", "印花"] };
  await modelStub.callTools([{ name: "offer_choices", input }]);
  await modelStub.reply("两种都可以。");
  await sendText(owner.page, agent.name, "一起挑纸吧");
  const card = agentMessagesWith(chat, "两种都可以。").getByRole("group", { name: input.question });
  await expect(card.getByRole("button")).toHaveCount(2);
  await modelStub.reply("就用这种。");
  await card.getByRole("button", { name: "印花" }).click();
  await expect(chat.locator(".msg.mine .choice-picked")).toHaveText("印花选项");
  await expect(card.getByRole("button", { pressed: true })).toBeDisabled();
  await expect(agentMessagesWith(chat, "就用这种。")).toHaveCount(1);
  await modelStub.reply("好。");
  await sendText(owner.page, agent.name, "换一种吧");
  await expect(agentMessagesWith(chat, "好。")).toHaveCount(1);
});

test("a single reply carries a named group poll and a sign-up changes live without posting another message", async ({ people }) => {
  test.skip(!canControlService, "needs the local service and its model stub");
  await modelStub.reset();
  const owner = await people.member("Ann", { open: false });
  const guest = await people.member("Bo", { open: false });
  const other = await people.member("Cy", { open: false });
  await befriend(owner, guest);
  await befriend(owner, other);
  const agent = await agentApi(owner, { name: "向导" + uniq(4) });
  const group = await groupApi(owner, [guest, other]);
  await addApi(owner, group.id, agent.id);
  const host = await people.openApp(owner);
  const member = await people.openApp(guest);
  const hostChat = await openChat(host, group.title);
  const guestChat = await openChat(member, group.title);
  const poll = { mode: "vote", question: "周末哪天？", options: ["周六", "周日"] };
  await modelStub.callTools([{ name: "start_poll", input: poll }], { text: "选个日子吧。" });
  await sendText(member, group.title, `@${agent.handle} 请大家投票选周末哪天`);
  const row = hostChat.getByRole("group", { name: poll.question });
  await expect(row.getByRole("button")).toHaveCount(2);
  await expect(agentMessagesWith(hostChat, "选个日子吧。")).toHaveCount(1);
  const count = await hostChat.locator(".msg").count();
  await guestChat.getByRole("button", { name: /周日，0 票/ }).click();
  await expect(row.getByRole("button", { name: /周日，1 票/ })).toBeVisible();
  await expect(hostChat.locator(".msg")).toHaveCount(count);
  const signup = { mode: "signup", question: "谁带什么？", options: ["相机", "水"] };
  await modelStub.callTools([{ name: "start_poll", input: signup }]);
  await modelStub.reply("大家分一下吧。");
  await sendText(member, group.title, `@${agent.handle} 换成认领物品`);
  await expect(row.getByText("已被新的投票代替")).toBeVisible();
  const form = hostChat.getByRole("group", { name: signup.question });
  await form.getByRole("button", { name: /相机.*我带/ }).click();
  await form.getByRole("button", { name: /水.*我带/ }).click();
  await expect(form.getByRole("button", { pressed: true })).toHaveCount(2);
  await expect(guestChat.getByRole("group", { name: signup.question }).getByRole("button", { name: /1 人/ })).toHaveCount(2);
});
