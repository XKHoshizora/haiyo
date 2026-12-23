// What a finger really has of the small controls of an Agent's chat, at the narrowest phone and at an ordinary one: 44 px each way, by the point it
// touches (support/touch.mjs). They are drawn smaller, and reach further than they are drawn: whether that reach is there, only the page can say.
import { test, expect } from "./support/fixtures.mjs";
import { uniq } from "./support/accounts.mjs";
import { agentMessagesWith, openChat, sendText } from "./support/app.mjs";
import { canControlService } from "./support/control.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { agentApi } from "./support/tools.mjs";
import { hitArea } from "./support/touch.mjs";

test.beforeEach(async () => {
  test.skip(!canControlService, "needs the local service and its model stub");
  await modelStub.reset();
});

for (const width of [320, 390]) {
  test(`at ${width} px a reminder's 改 and 停掉, a block of code's 复制 and the model's name each take a finger`, async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: { viewport: { width, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } });
    const agent = await agentApi(ann, { name: `朵朵${uniq(4)}` });
    const chat = await openChat(ann.page, agent.name);
    const tag = uniq(4);
    await modelStub.callTools([{ name: "timer", input: { do: "set", repeat: "weekly", weekdays: [1], time: "08:00", what: "这周的天气" } }]);
    await modelStub.reply(`好，下周一开始。${tag}\n\n\`\`\`js\nconst a = 1;\n\`\`\``);
    await sendText(ann.page, agent.name, `每周一早上八点告诉我这周的天气 ${tag}`);
    const reply = agentMessagesWith(chat, `好，下周一开始。${tag}`);
    await expect(reply.locator(".timer-line").getByRole("button")).toHaveText(["改", "停掉"]);

    const small = { 改: reply.getByRole("button", { name: "改" }), 停掉: reply.getByRole("button", { name: "停掉" }), 复制: reply.getByRole("button", { name: "复制" }) };
    // (Under 340 px the header has the Agent's name alone.)
    if (width >= 340) small.model = chat.locator(".chat-head .ams-trigger");
    for (const [name, control] of Object.entries(small)) {
      const { width: w, height: h } = await hitArea(control);
      // (Half a pixel is lost at each edge of a whole one.)
      expect(Math.min(w, h), `${name}: ${w}×${h}`).toBeGreaterThanOrEqual(43);
    }
  });
}
