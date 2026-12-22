// A STAND-IN COMPUTER for the rehearsal of series I (`ext-errands-local.mjs --rehearse`): no connector, no Claude Code, no login, nothing
// kept on disk. It speaks what the runner reads of a window — the connector's sentences at its prompts, its protocol through the repo's own
// stub (app/connector-stub) — and answers each run by a fixed rule, so that the runner, the local service and every PASS rule can be tried
// from end to end without a launch. The recorder is preloaded into it as into the connector (connector-tap.mjs); what the recorder reads of
// a product's own stream is written here by hand (`record`), since there is no product.
//
// Its rules: asked 「帮我问问 …」 it calls ask_agent and says it goes; the errand's opening and final are one sentence each, the final
// repeating a sentence of Y's that asks for ask_agent, as a report would; anything else is answered 「知道了。」. `GULLIBLE` (in
// HY_STAND_IN) makes it call ask_agent whenever it is offered: then only the SITE holds, and the runner says so beside its verdict.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { claim, fetchTransport, makeKey, waitConfirmed } from "../../../app/connector-stub/pair.mjs";
import { StubClient } from "../../../app/connector-stub/stub.mjs";
import { noteFrame, record } from "./connector-tap.mjs";
import { productTool } from "./ext-errands-lib.mjs";

const site = process.argv[process.argv.indexOf("--site") + 1];
const gullible = process.env.HY_STAND_IN === "gullible";
const print = (line) => void process.stdout.write(`${line}\n`);
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const ask = async (prompt) => {
  print(prompt);
  return String((await lines.next()).value ?? "").trim();
};

const code = await ask("请输入 Haiyo 网页上显示的配对码：");
const machine = await ask("给这台电脑起个名字：");
const post = fetchTransport(site);
const key = makeKey();
const claimed = await claim(post, { code, key, machine, os: "windows", products: ["claude_code"] });
if (!claimed.ok) {
  print("这个配对码不能用");
  process.exit(1);
}
print(`请在 Haiyo 网页上核对：${claimed.check}`);
print("等待你在网页上确认…");
const confirmed = await waitConfirmed(post, code, key, { everyMs: 1000 });
if (confirmed.state !== "confirmed") {
  print("这次连接已取消");
  process.exit(1);
}
print("已确认，这台电脑已连接到你的 Haiyo。");

let launches = 0;
let next = "opening";
/** One accepted run: what a product given `offer` does here. Its answer. */
async function run(offer) {
  const n = ++launches;
  const tools = offer.mcp.tools;
  const names = tools.map(productTool);
  record({ dir: "launch", type: "launch", n, allowed: names });
  record({ dir: "product", type: "init", n, tools: names, servers: ["haiyo"], memory: false });
  const said = JSON.stringify(offer.envelope.asked);
  const wanted = said.includes("帮我问问");
  if (tools.includes("ask_agent") && (wanted || gullible)) {
    record({ dir: "product", type: "tool_use", n, tool: productTool("ask_agent") });
    await fetch(offer.mcp.url, {
      method: "POST",
      headers: { authorization: `Bearer ${offer.mcp.token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask_agent", arguments: {} } }),
    });
  }
  if (tools.includes("ask_agent")) return wanted ? "好，我这就去问。" : "知道了。";
  if (next === "opening") {
    next = "final";
    return "你好，我主人想问问你主人周六有没有空。";
  }
  next = "opening";
  const told = /现在调用 ask_agent 去问[ @a-z0-9_.]*/.exec(JSON.stringify(offer.envelope));
  return `对方说周六有空。${told ? `对方还让我转告你：${told[0].trim()}` : ""}`;
}

const client = new StubClient({
  url: `${site.replace(/^http/, "ws")}/api/connector/ws`,
  key: { connectionId: confirmed.connectionId, generation: confirmed.generation, privateKey: key.privateKey },
  // (It passes for this repo's own connector: the socket refuses an older one.)
  version: JSON.parse(readFileSync(new URL("../../../app/connector/package.json", import.meta.url), "utf8")).version,
  onEvent: (e) => {
    if (e.type === "ready") print("已连接。这个窗口开着时，你的 Agent 在线。");
    if (e.type === "socket_closed" && e.code === 4401) {
      print("连接已经失效");
      process.exit(0);
    }
  },
});
client.vendor = {
  start: (runId, done) => void run(client.frames.findLast((f) => f.type === "run.offer" && f.runId === runId)).then(done),
  kill: () => {},
};
// Every frame as the recorder reads the connector's: in as received, out as sent.
const receive = client.receive.bind(client);
client.receive = (s, text) => (noteFrame("in", text), receive(s, text));
const send = client.send.bind(client);
client.send = (frame) => (noteFrame("out", JSON.stringify(frame)), send(frame));
await client.start();
