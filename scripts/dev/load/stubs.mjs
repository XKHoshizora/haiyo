// The load tool's stand-ins for the two upstreams (run.mjs): a model that answers in 2 to 8 seconds, streaming, and a judgement model that
// answers in a third of a second, nearly always "no". On 127.0.0.1, in the tool's own process. They keep counts only, never what they were
// sent. The browser suite's stubs (app/web/e2e/support) are not used: they are scripted by specs, need Playwright and keep every request.
import http from "node:http";
import { randomOf } from "./world.mjs";

/** How long the model thinks before its first word: the same always, so what is over it is the service's own. */
export const FIRST_WORD_MS = 500;
const ANSWER_MIN_MS = 2000;
const ANSWER_MAX_MS = 8000;
/** The pause between two pieces of an answer. */
const PIECE_MS = 120;
const JUDGE_MS = 300;
/** One judgement in this many says yes. */
const YES_ONE_IN = 25;

/** What the memory feature's own calls are answered with (told apart by their system text), so that they end well and change nothing. */
const HOUSEKEEPING = [
  ["记忆整理员", '{"ops":[]}'],
  ["听说整理员", '{"entries":[],"drop":[]}'],
  ["对话摘要整理员", '{"人物与称呼":[],"说过的事":[{"said_by":null,"text":"聊过几件事，都有了答复"}],"定下的事":[],"还没解决的":[]}'],
];

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const read = (req) =>
  new Promise((done, failed) => {
    const parts = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => done(Buffer.concat(parts).toString("utf8")));
    req.on("error", failed);
  });
const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

function judged(questions, random) {
  const answers = {};
  for (const [key, q] of Object.entries(questions ?? {})) {
    const yes = random() * YES_ONE_IN < 1;
    if (q?.type === "choice") {
      const names = Object.keys(q.criteria ?? {});
      const choice = (yes ? names.find((n) => n !== "nobody") : undefined) ?? (names.includes("nobody") ? "nobody" : names[0]);
      const rest = names.length > 1 ? 0.04 / (names.length - 1) : 0;
      answers[key] = { type: "choice", choice, confidence: 0.96, probabilities: Object.fromEntries(names.map((n) => [n, n === choice ? 0.96 : rest])) };
    } else answers[key] = { noul: yes ? 0.96 : 0.03 };
  }
  return { answers };
}

/** Starts both; `{modelUrl, judgeUrl, counts(), close()}`. */
export async function startStubs(seed) {
  const random = randomOf(seed ^ 0x5bd1e995);
  const counts = { replies: 0, housekeeping: 0, judgements: 0, now: 0, most: 0 };

  async function answer(req, res) {
    const body = JSON.parse(await read(req));
    if (req.url.endsWith("/judge")) {
      counts.judgements += 1;
      await sleep(JUDGE_MS);
      return json(res, 200, judged(body.questions, random));
    }
    const system = JSON.stringify((body.messages ?? []).filter((m) => m.role === "system" || m.role === "developer"));
    const kept = HOUSEKEEPING.find(([mark]) => system.includes(mark))?.[1];
    const usage = { prompt_tokens: 900, completion_tokens: 120, total_tokens: 1020 };
    if (body.stream !== true) return json(res, 200, { id: "load", object: "chat.completion", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: kept ?? "好的。" }, finish_reason: "stop" }], usage });
    if (kept) counts.housekeeping += 1;
    else counts.replies += 1;
    counts.now += 1;
    counts.most = Math.max(counts.most, counts.now);
    const send = (delta, finish = null, more = {}) => {
      if (!res.destroyed) res.write(`data: ${JSON.stringify({ id: "load", object: "chat.completion.chunk", created: 1_700_000_000, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...more })}\n\n`);
    };
    try {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const until = Date.now() + (kept ? FIRST_WORD_MS : ANSWER_MIN_MS + random() * (ANSWER_MAX_MS - ANSWER_MIN_MS));
      await sleep(FIRST_WORD_MS);
      send({ role: "assistant", content: "" });
      if (kept) send({ content: kept });
      else do {
        send({ content: "好的，我看一下。" });
        await sleep(PIECE_MS);
      } while (Date.now() < until && !res.destroyed);
      send({}, "stop");
      if (!res.destroyed) res.end(`data: ${JSON.stringify({ id: "load", object: "chat.completion.chunk", created: 1_700_000_000, model: body.model, choices: [], usage })}\n\ndata: [DONE]\n\n`);
    } finally {
      counts.now -= 1;
    }
  }

  const server = http.createServer((req, res) => {
    if (req.method !== "POST") return json(res, 200, { object: "list", data: [{ id: "load-chat", owned_by: "load" }] });
    answer(req, res).catch(() => res.destroy());
  });
  await new Promise((up, failed) => server.once("error", failed).listen(0, "127.0.0.1", up));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    modelUrl: `${base}/v1`,
    judgeUrl: `${base}/v1/judge`,
    counts: () => ({ ...counts }),
    close: () =>
      new Promise((down) => {
        server.close(down);
        server.closeAllConnections();
      }),
  };
}
