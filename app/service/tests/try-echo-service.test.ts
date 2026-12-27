import { expect, it } from "vitest";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { markOf, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

// scripts/try-echo.mjs puts the request of an Agent called in a group of people together itself (`peopleTurn`), out of the service's own
// functions. What it measures is worth something only while that is what the service sends. (Its groups of Agents are `groupTurn`'s, held to
// the service by simulate-agent-groups-service.test.ts.)
const bench = await import(new URL("../scripts/try-echo.mjs", import.meta.url).href);
const gateway = scriptedGateway();
const { app } = useApp({ env: SITE_ENV, models: gateway, agentWorker: false });

const plain = (text: string, mark: string) => text.replaceAll(mark, "MARK").replace(/今天是.*?。(\n这周：[^\n]*)?/, "今天。");

it("an Agent called after another has answered is sent what the bench sends; two called in one line are not shown each other's answers", async () => {
  const person = async (name: string) => ({ ...(await signUp(app, name)), name });
  const [mia, owen, ned] = [await person("mia"), await person("owen"), await person("ned")];
  const conversation = await group(app, mia, "宿舍四人组", [owen, ned]);
  const cards = [
    { name: "青柠", handle: "qingning", owner: owen, intro: "电脑管家", field: "电脑", persona: "干脆，讲步骤。" },
    { name: "榛子", handle: "zhenzi", owner: mia, intro: "爱拆东西", field: "硬件", persona: "好奇，喜欢追问细节。" },
  ];
  const members = [];
  for (const { owner, ...card } of cards) {
    const agent = await mustCreateAgent(app, owner, { ...card, model: { source: "site", id: "fast" } });
    expect((await api(app, owner, "POST", `/api/conversations/${conversation}/members`, { principalId: agent.id })).status).toBe(201);
    members.push({ ...card, id: agent.id as string, handle: agent.handle as string, owner: owner.name, ownerId: owner.id, ownerHandle: owner.handle });
  }
  const room = { title: "宿舍四人组", people: [mia, owen, ned].map(({ id, name, handle }) => ({ id, name, handle })), members };
  const lines: Array<{ seq: number; who: string; agent: boolean; name: string; handle: string; text: string }> = [];
  const heard = (who: { id: string; name: string; handle: string }, agent: boolean, text: string) => lines.push({ seq: lines.length + 1, who: who.id, agent, name: who.name, handle: who.handle, text });
  const says = async (who: Actor & { name: string }, text: string) => {
    expect((await api(app, who, "POST", `/api/conversations/${conversation}/messages`, { text, clientTxn: `echo${lines.length}` })).status).toBe(201);
    heard(who, false, text);
  };
  const answers = async (text: string) => {
    gateway.reply(text);
    expect(await app.agentWorker.runOnce()).toBe(true);
    return gateway.calls.at(-1)!;
  };

  await says(ned, "毕业照那天谁带相机？");
  await says(mia, "@qingning 笔记本风扇一直响，怎么办？");
  await answers("先看看谁占着处理器，再清一下出风口的灰。");
  heard(members[0]!, true, "先看看谁占着处理器，再清一下出风口的灰。");
  await says(mia, "@zhenzi 你也说说，还有什么要看的？");
  const theirs = await answers("听听是什么声音。");
  heard(members[1]!, true, "听听是什么声音。");

  const mine = bench.peopleTurn(room, lines.slice(0, 4), members[1], new Date());
  expect(plain(mine.system, mine.mark)).toBe(plain(theirs.system, markOf(theirs)));
  expect(plain(JSON.stringify(mine.messages), mine.mark)).toBe(plain(JSON.stringify(theirs.messages), markOf(theirs)));
  expect(JSON.stringify(theirs.messages)).toContain("清一下出风口的灰");
  expect(JSON.stringify(theirs.messages)).toMatch(/〔\w+ 系统〕轮到你说了，只回答眼前这句话。大家都看到了青柠刚说的/);

  await says(ned, "@qingning @zhenzi 换个硅脂有用吗？");
  await answers("用了三年以上就有用。");
  const second = await answers("有用，顺便看看风扇轴承。");
  expect(JSON.stringify(second.messages)).toContain("换个硅脂有用吗");
  expect(JSON.stringify(second.messages)).not.toContain("三年以上");
});
