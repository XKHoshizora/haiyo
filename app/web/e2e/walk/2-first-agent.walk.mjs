// The first Agent: by the form (nothing filled in, a name that is wrong, the model's menu, the draft), its greeting; and by talking: an
// Agent with only a name and a model asks who it should be, and what comes of the talk is a card to confirm. Then its page.
import { SMALL, home, test, expect, isPhone, look, onAnOpenSite, screenOf } from "./walk.mjs";
import { grantPoints } from "../support/accounts.mjs";
import { FREE_MODEL, agentMessagesWith, chatPane, chooseModelUi, createAgentUi, goTo, openAgentDetail, sendText } from "../support/app.mjs";
import { CONFIRMED_REPLY, modelStub } from "../support/model-stub.mjs";

onAnOpenSite();

const PERSONA = "你是一位做了二十年菜的朋友，说话直接、爱开玩笑。\n先问家里有什么，再给一个二十分钟能做完的做法；分量按两个人算。\n不确定的地方就说不确定，不要编。";

test("first Agent: by the form", async ({ people }) => {
  const lin = await people.member("lin", { displayName: "小林", contextOptions: screenOf() });
  const page = lin.page;
  await page.getByRole("button", { name: "创建我的第一个 Agent" }).first().click();
  const form = page.getByRole("region", { name: "创建 Agent" });
  await expect(form).toBeVisible();
  await look(page, "201-form-empty");
  await form.getByLabel("名称", { exact: true }).fill("阿厨");
  await look(page, "202-form-named");
  await form.getByLabel("模型", { exact: true }).first().click();
  await look(page, "203-model-menu", { settle: 700 });
  await page.keyboard.press("Escape");
  await chooseModelUi(page, form, FREE_MODEL);
  await look(page, "204-form-model-chosen");
  await form.getByLabel("人设", { exact: true }).scrollIntoViewIfNeeded();
  await modelStub.reply(PERSONA, SMALL);
  await form.getByRole("button", { name: "帮我起草" }).click();
  await expect(form.getByLabel("人设", { exact: true })).toHaveValue(/二十年菜/);
  await look(page, "205-form-drafted");
  await form.getByLabel("怎么称呼你", { exact: true }).scrollIntoViewIfNeeded();
  await look(page, "206-form-profile");
  await form.locator(".form-card").last().scrollIntoViewIfNeeded();
  await look(page, "207-form-cards");
  if (isPhone()) {
    for (const [n, title] of [["208", "群聊"], ["209", "记忆"]]) {
      await form.locator(".form-card-head").getByRole("button", { name: title, exact: true }).click();
      await form.locator(".form-card-head").getByRole("button", { name: title, exact: true }).evaluate((el) => el.scrollIntoView({ block: "start" }));
      await look(page, `${n}-form-card-open`);
    }
  }
  const rule = form.getByText("怎么算的", { exact: true });
  await rule.click();
  await rule.scrollIntoViewIfNeeded();
  await look(page, "209b-how-it-is-counted");
  await form.getByRole("button", { name: "创建 Agent", exact: true }).click();
  const chat = chatPane(page, "阿厨");
  await expect(chat).toBeVisible();
  await expect(agentMessagesWith(chat, "你好")).toHaveCount(1, { timeout: 30_000 });
  await look(page, "210-greeting", { settle: 800 });
  // Back from the first conversation: where does a stranger land?
  if (isPhone()) await chat.getByRole("button", { name: "返回列表" }).click();
  await look(page, "211-list-with-first-agent");
  const detail = await openAgentDetail(page, "阿厨");
  await look(page, "212-agent-page");
  await detail.locator(".page-body, .agent-detail").first().evaluate((el) => el.scrollTo(0, 100_000));
  await look(page, "213-agent-page-foot");
  for (const [n, tab] of [["214", "记忆宫殿"], ["215", "会话"], ["216", "动态"], ["217", "别人"], ["218", "用量"]]) {
    const one = detail.getByRole("tab", { name: tab });
    if ((await one.count()) === 0) continue;
    await one.click();
    await look(page, `${n}-agent-tab`);
  }
  await page.goBack();
  await look(page, "219-back-from-tab");
});

test("first Agent: by talking", async ({ people }) => {
  const lin = await people.member("lin", { displayName: "小林", contextOptions: screenOf() });
  const page = lin.page;
  await grantPoints(lin, "100");
  const chat = await createAgentUi(page, { name: "小周" });
  await look(page, "221-greeting-no-persona", { settle: 800 });
  await modelStub.reply("好呀。你想让我更像朋友，还是更像助理？平时最想让我帮哪件事？", SMALL);
  await sendText(page, "小周", "帮我管一下每天吃什么，别太啰嗦");
  await expect(agentMessagesWith(chat, "更像朋友")).toHaveCount(1);
  const block = `我整理好了，你看看：\n<af-intro>帮你想每天吃什么</af-intro>\n<af-field>家常菜</af-field>\n<af-call>小林</af-call>\n<af-about>\n不想听太多废话\n每天要想吃什么\n</af-about>\n<af-persona>${PERSONA}</af-persona>`;
  await modelStub.reply(block, SMALL);
  await sendText(page, "小周", "像朋友就行");
  const card = agentMessagesWith(chat, "我整理好了").locator(".proposal-card");
  await expect(card).toContainText("待你确认");
  await look(page, "222-proposal-card");
  await card.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await look(page, "223-proposal-card-top");
  await card.getByRole("button", { name: "确认", exact: true }).click();
  await expect(agentMessagesWith(chat, CONFIRMED_REPLY)).toHaveCount(1);
  await look(page, "224-proposal-confirmed", { settle: 800 });
  await home(page);
  await goTo(page, "Agent");
  await look(page, "225-agents-list");
});
