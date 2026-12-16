import { test, expect } from "./support/fixtures.mjs";
import { uniq } from "./support/accounts.mjs";
import { agentMessagesWith, openChat, sendText } from "./support/app.mjs";
import { canControlService, restartService } from "./support/control.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { agentApi } from "./support/tools.mjs";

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
