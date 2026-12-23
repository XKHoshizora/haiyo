// The first conversation with an Agent: a long answer with a table, code and a chart; a table file and a PDF the Agent made; buttons to
// choose from; photos and a PDF of mine; a reminder; what is remembered and 「以后别用表情」; another model; and what goes wrong: a model
// that refuses, no network, a picture that is too large.
import { writeFileSync } from "node:fs";
import { SMALL, agentPage, test, expect, isPhone, look, onAnOpenSite, screenOf } from "./walk.mjs";
import { grantPoints } from "../support/accounts.mjs";
import { agentMessagesWith, chatPane, composer, messageList, openChat, runStatusLine, sendText, stageFiles, streamingBubble, waitStagedDone } from "../support/app.mjs";
import { timersDueNow } from "../support/db.mjs";
import { png, randomFile } from "../support/files.mjs";
import { modelStub } from "../support/model-stub.mjs";
import { agentApi } from "../support/tools.mjs";
import { twoPagePdf } from "../../tests/pdf-files.js";

onAnOpenSite();

const LONG = `三天的安排，按你说的不赶路来排。

## 每天做什么

| 日期 | 上午 | 下午 | 晚上 | 大约花费 |
|---|---|---|---|---|
| 周五 | 高铁到杭州 | 西湖边走走，断桥到苏堤 | 知味观吃小笼包 | 420 元 |
| 周六 | 灵隐寺，早点去人少 | 龙井村喝茶 | 看印象西湖 | 560 元 |
| 周日 | 坐高铁去苏州，看拙政园 | 平江路 | 返程 | 380 元 |

## 出发前

1. **订票**：周五的票最好今天就买。
2. **订房**：住在湖滨附近，走路就能到西湖。
3. 带一把伞，周六可能有雨。

> 灵隐寺周六早上八点以后排队会很长。

算花费的小脚本在这里：

\`\`\`python
def total(days, tickets=2, per_day_hotel_price=380, daily_food_budget_for_two_people=160):
    """三天两个人一共要花多少"""
    return days * (per_day_hotel_price + daily_food_budget_for_two_people) + tickets * 146

print(total(3))
\`\`\`

路线画成图是这样：

\`\`\`mermaid
flowchart TD
  A[周五 到杭州] --> B{下雨吗}
  B -->|不下| C[西湖边走走]
  B -->|下| D[去博物馆]
  C --> E[周六 灵隐寺和龙井村]
  D --> E
  E --> F[周日 去苏州再返程]
\`\`\`
`;

const TABLE = {
  name: "三日花费.xlsx",
  sheets: [
    {
      name: "花费",
      columns: [
        { title: "日期", type: "text" },
        { title: "交通（元）", type: "money" },
        { title: "住宿（元）", type: "money" },
        { title: "合计（元）", type: "money", calc: "[交通（元）]+[住宿（元）]", total: "sum" },
        { title: "备注", type: "text" },
      ],
      rows: [
        ["周五", 146, 380, null, "高铁二等座"],
        ["周六", 40, 380, null, "打车两次"],
        ["周日", 120, 0, null, "苏州返程"],
      ],
    },
  ],
};

/** Who talks with which Agent in the part under way. */
let talk = null;
// A site kept between runs outlives the part: a reminder still on there would come every week and take the stand-in model's next words.
test.afterEach(async () => {
  if (talk === null) return;
  const { lin, agent } = talk;
  talk = null;
  const { timers } = await (await lin.request.get(`/api/agents/${agent.id}/timers`)).json();
  for (const timer of timers.filter((t) => t.state === "on")) expect((await lin.request.post(`/api/timers/${timer.id}/stop`, { data: {} })).status()).toBe(200);
});

async function withAgent(people, name = "阿厨") {
  const lin = await people.member("lin", { displayName: "小林", contextOptions: screenOf() });
  await grantPoints(lin, "100");
  const agent = await agentApi(lin, { name });
  talk = { lin, agent };
  const page = lin.page;
  await page.reload();
  const chat = await openChat(page, name);
  return { lin, agent, page, chat };
}
const showTop = (locator) => locator.evaluate((el) => el.scrollIntoView({ block: "start" }));

test("a first conversation: the long answer, a table, code, a chart", async ({ people }) => {
  const { page, chat } = await withAgent(people);
  await modelStub.hangAfter("三天的安排，按你说的不赶路来排。\n\n## 每天做什么\n\n先说周五：高铁到杭州，", SMALL);
  await composer(chat).fill("周末想去杭州和苏州玩三天，两个人，不赶路，帮我排一下");
  await look(page, "301-typed", { themes: ["light"] });
  await chat.getByRole("button", { name: "发送", exact: true }).click();
  await expect(streamingBubble(chat)).toContainText("先说周五");
  await look(page, "302-answer-being-written", { settle: 900 });
  await modelStub.release("下午西湖边走走。");
  await expect(agentMessagesWith(chat, "下午西湖边走走")).toHaveCount(1);
  await modelStub.reply(LONG, SMALL);
  await sendText(page, "阿厨", "说详细点，最好有表格和路线图");
  const reply = agentMessagesWith(chat, "大约花费");
  await expect(reply).toHaveCount(1);
  await expect(reply.getByRole("img", { name: "Mermaid 图" })).toBeVisible({ timeout: 20_000 });
  await look(page, "303-long-answer-as-it-lands", { settle: 800 });
  await showTop(reply);
  await look(page, "304-long-answer-table");
  await showTop(reply.locator(".md-code").first());
  await look(page, "305-code");
  await reply.getByRole("img", { name: "Mermaid 图" }).evaluate((el) => el.scrollIntoView({ block: "center" }));
  await look(page, "306-chart", { settle: 900 });
  await reply.locator(".bubble").first().click({ button: "right", position: { x: 20, y: 12 } });
  await look(page, "307-message-menu");
  await page.keyboard.press("Escape");
});

test("a first conversation: a file the Agent made, buttons to choose from, pictures and a PDF of mine", async ({ people }) => {
  const { page, chat } = await withAgent(people);
  await modelStub.callTools([{ name: "offer_choices", input: { question: "想先看哪个？", options: ["每天的花费", "要带的东西", "哪里好吃"] } }], SMALL);
  await modelStub.reply("行程差不多了。", SMALL);
  await sendText(page, "阿厨", "接下来做什么");
  await expect(chat.getByRole("group", { name: "想先看哪个？" }).getByRole("button")).toHaveCount(3);
  await look(page, "311-choices");
  await modelStub.callTools([{ name: "send_file", input: TABLE }], SMALL);
  await modelStub.reply("做好了，合计那一列是自动算的。", SMALL);
  await chat.getByRole("button", { name: "每天的花费" }).click();
  await expect(agentMessagesWith(chat, "合计那一列").locator(".file-card")).toHaveCount(1, { timeout: 20_000 });
  await look(page, "312-table-file", { settle: 900 });
  await modelStub.callTools([{ name: "send_file", input: { name: "杭州三日.pdf", content: "# 杭州三日\n\n周五到，周日回。\n\n- 带伞\n- 订票\n\n| 天 | 去哪 |\n|---|---|\n| 周五 | 西湖 |" } }], SMALL);
  await modelStub.reply("排成 PDF 了，可以直接打印。", SMALL);
  await sendText(page, "阿厨", "再给我一份能打印的");
  const pdf = agentMessagesWith(chat, "可以直接打印");
  await expect(pdf.locator(".file-card")).toHaveCount(1, { timeout: 20_000 });
  await look(page, "313-pdf-file", { settle: 900 });
  await pdf.getByRole("button", { name: /^打开 杭州三日/ }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await look(page, "314-pdf-open", { settle: 1500 });
  await page.goBack();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Three photos and a PDF of mine.
  const photos = [["西湖.png", 900, 600], ["断桥.png", 600, 900], ["小笼包.png", 800, 800]].map(([name, w, h]) => ({ name, mimeType: "image/png", buffer: png(w, h) }));
  await stageFiles(page, "阿厨", photos, "选择图片或视频");
  await stageFiles(page, "阿厨", { name: "酒店确认单.pdf", mimeType: "application/pdf", buffer: twoPagePdf() });
  await waitStagedDone(chat, 4);
  await composer(chat).fill("照片和确认单都在这了");
  await look(page, "315-staged");
  await modelStub.reply("收到，三张照片和一份确认单。入住是周五下午两点以后。", SMALL);
  await chat.getByRole("button", { name: "发送", exact: true }).click();
  await expect(agentMessagesWith(chat, "入住是周五")).toHaveCount(1, { timeout: 30_000 });
  await look(page, "316-photos-and-pdf-sent", { settle: 1200 });
  await messageList(chat).locator(".attachment-image, .album-cell").first().click();
  await look(page, "317-photo-open", { settle: 900 });
  await page.goBack();

  // A picture that is too large, and a file that is.
  await stageFiles(page, "阿厨", { name: "全景.png", mimeType: "image/png", buffer: png(9000, 6000) }, "选择图片或视频");
  await look(page, "318-picture-too-large", { settle: 2500 });
  await chat.locator(".staging-chip").first().getByRole("button").first().click().catch(() => {});
  // (Handed over by its path: Playwright takes no buffer of this size.)
  const big = test.info().outputPath("录像.zip");
  writeFileSync(big, randomFile(130 * 1024 * 1024));
  await stageFiles(page, "阿厨", big);
  await look(page, "319-file-too-large", { settle: 2500 });
});

test("a first conversation: a reminder, what is remembered, another model", async ({ people }) => {
  const { lin, agent, page, chat } = await withAgent(people);
  await modelStub.callTools([{ name: "timer", input: { do: "set", repeat: "weekly", weekdays: [1], time: "08:00", what: "这周的天气" } }], SMALL);
  await modelStub.reply("好，每周一早上八点跟你说这周的天气。", SMALL);
  await sendText(page, "阿厨", "每周一早上八点提醒我看这周的天气");
  await expect(agentMessagesWith(chat, "每周一早上八点跟你说").locator(".timer-line")).toHaveCount(1);
  await look(page, "321-reminder-set");
  await agentMessagesWith(chat, "每周一早上八点跟你说").locator(".timer-line").getByRole("button", { name: "改" }).click();
  await look(page, "322-reminder-change");
  await page.keyboard.press("Escape");
  if ((await page.getByRole("dialog").count()) > 0) await page.goBack();
  await modelStub.reply("早。这周三有雨，记得带伞。", SMALL);
  expect(await timersDueNow(agent.id)).toBe(1);
  await expect(agentMessagesWith(chat, "这周三有雨")).toHaveCount(1, { timeout: 20_000 });
  await look(page, "323-reminder-came");

  // 「以后别用表情」: what it wrote down of it, by its own review a second after the talk went quiet.
  await modelStub.memoryAnswer("review", "别用表情", JSON.stringify({ ops: [{ op: "add", kind: "owner", text: "不喜欢消息里用表情" }] }));
  await modelStub.reply("好，不用了。", SMALL);
  await sendText(page, "阿厨", "以后别用表情");
  await expect(agentMessagesWith(chat, "好，不用了。")).toHaveCount(1);
  const chip = messageList(chat).locator(".memory-chip");
  await expect(chip.first()).toBeVisible({ timeout: 30_000 });
  await look(page, "324-it-noted-something");
  await chip.first().click();
  await look(page, "325-what-it-noted");

  // Its page: 到点做的事, 记忆宫殿 with what it learned (the ways of speaking as the service answers them), then mine in 设置.
  for (const [text, vault] of [["周末一般早起", false], ["对花生过敏", true]]) {
    expect((await lin.request.post("/api/memory/notes", { data: { text, vault } })).status()).toBe(201);
  }
  await page.route(/\/api\/agents\/[^/]+\/learned$/, async (route) => {
    const real = await (await route.fetch()).json();
    await route.fulfill({ json: { ...real, manners: { active: [{ id: "m1", text: "消息里不用表情", said: ["以后别用表情"] }], watching: [{ id: "m2", text: "回答短一点", said: ["太长了"] }] } } });
  });
  const detail = await agentPage(page, "阿厨");
  await detail.getByRole("tab", { name: "到点做的事" }).click();
  await look(page, "326-timers-tab");
  await detail.getByRole("tab", { name: "记忆宫殿" }).click();
  await expect(detail.getByText("怎么跟你说话")).toBeVisible();
  await look(page, "327-memory-tab");
  await page.goto("/settings");
  await page.getByRole("button", { name: /记忆宫殿/ }).first().click();
  await look(page, "328-about-me");
  await page.evaluate(() => document.querySelector(".page-body")?.scrollTo(0, 100_000));
  await look(page, "329-about-me-foot");

  // Another model, from the chat's header; then its persona, by 编辑.
  await page.goto("/");
  await openChat(page, "阿厨");
  await chatPane(page, "阿厨").locator(".chat-head .ams-trigger").click();
  await look(page, "331-model-from-the-chat", { settle: 700 });
  await page.keyboard.press("Escape");
  await chatPane(page, "阿厨").getByRole("button", { name: "会话资料" }).click();
  await look(page, "332-details");
  await page.goBack();
  const again = await agentPage(page, "阿厨");
  await again.getByRole("button", { name: "编辑", exact: true }).click();
  await expect(page.getByRole("region", { name: "编辑 Agent" })).toBeVisible();
  await look(page, "333-edit");
});

test("a first conversation: what goes wrong", async ({ people, context }) => {
  void context;
  const { lin, page, chat } = await withAgent(people);
  await modelStub.script({ status: 400, message: "upstream refused" });
  await sendText(page, "阿厨", "今天吃什么");
  await expect(runStatusLine(chat)).toHaveCount(1, { timeout: 30_000 });
  await look(page, "341-model-refuses");
  await modelStub.script({ status: 401, message: "bad key" });
  await runStatusLine(chat).getByRole("button", { name: "重试" }).click();
  await expect(runStatusLine(chat)).toHaveCount(1, { timeout: 30_000 });
  await look(page, "342-model-refuses-again", { settle: 1200 });
  await lin.context.setOffline(true);
  await composer(chat).fill("听得到吗");
  await chat.getByRole("button", { name: "发送", exact: true }).click();
  await look(page, "343-no-network", { settle: 2500 });
  await page.waitForTimeout(12_000);
  await look(page, "344-no-network-later");
  await lin.context.setOffline(false);
  await look(page, "345-network-back", { settle: 6000 });
  if (isPhone()) await chat.getByRole("button", { name: "返回列表" }).click();
  await look(page, "346-list-after");
  // An address that is nobody's.
  await page.goto("/chat/00000000-0000-4000-8000-000000000000");
  await look(page, "347-chat-that-is-not", { settle: 1500 });
  await page.goto("/there-is-no-such-page");
  await look(page, "348-page-that-is-not", { settle: 1500 });
});
