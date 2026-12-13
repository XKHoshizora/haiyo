// A local stand-in for a model service, and how a test scripts it. The runner process (system.mjs) runs the server on
// 127.0.0.1; the service under test reaches it as its site models and as a person's own provider. It speaks OpenAI Chat
// Completions, streamed (`POST …/chat/completions`), Anthropic Messages, streamed (`POST …/messages`, the protocol whose
// thinking the service shows), the model list both have (`GET …/models`, each model's maker as its `owned_by`), and 检测接口's
// one-token probe on each of the two, not streamed (so a provider at the stub is detected as serving exactly those two: the
// probes of Responses and Gemini get a 404); the wire shapes are those of
// app/service/tests/helpers/models.ts `protocolStub()`. Tests script it through the control endpoint (control.mjs):
// what the next calls answer, and what each call was sent. A step may end in tool calls (`toolCalls`: an OpenAI `tool_calls`
// delta, an Anthropic `tool_use` block), which is how a spec makes an Agent look something up (`modelStub.callTools`).
import { createHash } from "node:crypto";
import http from "node:http";
import { expect } from "@playwright/test";
import { controlCall } from "./control.mjs";

/** What a call answers when nothing is scripted. */
export const DEFAULT_REPLY = "好的，收到。";
/** The usage every answer reports unless its step names another: small, so a person's free allowance lasts a while. */
export const DEFAULT_USAGE = { input: 20, output: 10 };
/**
 * The model names `GET …/models` lists: two of the stub's own (unknown to the service's model catalogue), two the
 * catalogue knows, and one that is no chat model.
 */
export const STUB_MODELS = ["stub-chat", "stub-vision", "gpt-4o-mini", "claude-sonnet-5-5", "text-embedding-3-small"];

/** Chunks of at most `size` code points (a surrogate pair is never split). */
function chunks(text, size) {
  const points = Array.from(text);
  const out = [];
  for (let i = 0; i < points.length; i += size) out.push(points.slice(i, i + size).join(""));
  return out;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Each listed model's maker as its `owned_by` names it (what a relay such as New API lists): detection picks the model it asks on
 * an interface by its maker (app/service src/providers/probe.ts `probeModel`), so the stub's Claude is asked on Messages.
 */
const makerOf = (id) => (id.startsWith("claude") ? "anthropic" : id.startsWith("gemini") ? "google" : "openai");

/**
 * Whether a POST is one of 检测接口's probes (probe.ts `PROBES`), by its shape alone: not streamed, and one of the four bodies. Told
 * apart before anything else is done with it, so that a probe the stub refuses (Responses, Gemini: it serves neither) is not
 * counted among the calls either. Every other call (a reply, 测试, the memory feature) is streamed.
 */
function isProbe(path, body) {
  if (!body || typeof body !== "object" || body.stream === true) return false;
  if (path.endsWith("/chat/completions") || path.endsWith("/messages")) return body.max_tokens === 1;
  if (path.endsWith("/responses")) return body.input === "hi" && body.max_output_tokens === 16 && body.store === false;
  if (path.endsWith(":generateContent")) return body.generationConfig?.maxOutputTokens === 1;
  return false;
}

/** The answers to 检测接口's probes: Chat Completions and Messages, not streamed, one token. */
const PROBE_ANSWERS = {
  openai: (model) => ({ id: "chatcmpl-e2e-probe", object: "chat.completion", model, choices: [{ index: 0, message: { role: "assistant", content: "h" }, finish_reason: "length" }] }),
  anthropic: (model) => ({ id: "msg_e2e_probe", type: "message", role: "assistant", model, content: [{ type: "text", text: "h" }], stop_reason: "max_tokens" }),
};

/**
 * A new Agent's greeting before its owner has written (app/service src/agents/runtime/prompt.ts `GREETING_LINE` and
 * `GREETING_TURN`): its model's own reply, which the stub answers with `GREETING_REPLY` without taking a scripted step — a
 * greeting comes as an Agent is made, and must not eat what a spec scripted for the next reply. Not among `calls()`.
 */
const GREETING_MARK = "简短地向主人打个招呼";
const GREETING_ALONE = "（主人刚刚创建了你，还没有说话。）";
export const GREETING_REPLY = "你好，我是你刚刚创建的 Agent。想让我成为什么样的伙伴？";
/**
 * And the hello of an Agent created with a persona (prompt.ts `helloLine`; owner, 2026-12-04), answered so too: it comes whenever a spec
 * makes an Agent with a persona and a model.
 */
const HELLO_MARK = "这是你和主人的第一次见面";
export const HELLO_REPLY = "你好，我按你写的设定来，有事随时叫我。";
/**
 * Two more of the service's own calls (user test of 2026-12-04), answered the same way, never taking a scripted step: the reply queued
 * when the owner confirms a proposal (prompt.ts `CONFIRMED_LINE`, its turn `CONFIRMED_TURN`), and the one more call a proposal that
 * came with no words of its own makes for them (`OWN_WORDS_TURN`, worker.ts `withOwnWords`).
 */
const CONFIRMED_MARK = "主人刚刚确认了你的设定提议，新的设定已经生效。";
const CONFIRMED_ALONE = "（主人刚刚点了确认，设定提议已经生效。）";
export const CONFIRMED_REPLY = "好了，新设定已经生效。以后想改，到我的「资料」里点「编辑」就行。";
const OWN_WORDS_ASK = "（系统：你上一条回复只有设定卡片，没有你自己说的话。";
export const OWN_WORDS_REPLY = "这是我整理的设定卡片，你点确认之前什么都不会变。";

/**
 * The words that tell a memory call from a reply: a distinctive phrase of the memory review's, the hearsay call's and the
 * conversation summary writer's system text. The writer now runs BEFORE the reply it makes room for (agents/summary/prompt.ts):
 * unrecognised, it would take the step scripted for that reply.
 */
const MEMORY_MARKS = { review: "记忆整理员", hearsay: "听说整理员", summary: "对话摘要整理员" };
/** The writer's answer has four fixed lists (agents/summary/prompt.ts SECTIONS); one item nobody in particular said, so it is kept. */
const SUMMARY_DEFAULT = JSON.stringify({ 人物与称呼: [], 说过的事: [{ said_by: null, text: "前面问过几个问题，都已经回答" }], 定下的事: [], 还没解决的: [] });
/** What a memory call answers when no rule matches it: nothing worth keeping (the summary: one line, so the fold is written). */
const MEMORY_DEFAULTS = { review: '{"ops":[]}', hearsay: '{"entries":[],"drop":[]}', summary: SUMMARY_DEFAULT };

/** Decodes a base64 `data:` URL into `{mime, bytes, sha256}` (null when not a base64 data URL). */
function decodeDataUrl(url) {
  const match = typeof url === "string" ? /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(url) : null;
  if (!match) return null;
  const buf = Buffer.from(match[2], "base64");
  return { mime: match[1], bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") };
}

/** Decodes raw base64 payload + media type (Anthropic's `source`) into `{mime, bytes, sha256}` (null if missing). */
function decodeBase64(mime, data) {
  if (typeof mime !== "string" || typeof data !== "string") return null;
  const buf = Buffer.from(data, "base64");
  return { mime, bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") };
}

/**
 * Normalises one message's `content` (OpenAI Chat Completions, Anthropic Messages, or Responses) into ordered parts that
 * preserve binary payloads alongside text (`{type: "text", text}`, `{type: "image", mime, bytes, sha256}`,
 * `{type: "file", name, mime, bytes, sha256}`). Unlike `textsOf`, nothing binary is dropped.
 */
function contentParts(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" || part.type === "input_text") {
      out.push({ type: "text", text: String(part.text ?? "") });
    } else if (part.type === "image_url") {
      const decoded = decodeDataUrl(part.image_url?.url);
      out.push({ type: "image", ...(decoded ?? { mime: null, bytes: 0, sha256: null }) });
    } else if (part.type === "input_image") {
      const decoded = decodeDataUrl(part.image_url);
      out.push({ type: "image", ...(decoded ?? { mime: null, bytes: 0, sha256: null }) });
    } else if (part.type === "image" && part.source?.type === "base64") {
      const decoded = decodeBase64(part.source.media_type, part.source.data);
      out.push({ type: "image", ...(decoded ?? { mime: null, bytes: 0, sha256: null }) });
    } else if (part.type === "file" && part.file) {
      const decoded = decodeDataUrl(part.file.file_data);
      out.push({ type: "file", name: part.file.filename ?? null, ...(decoded ?? { mime: null, bytes: 0, sha256: null }) });
    } else if (part.type === "input_file") {
      const decoded = decodeDataUrl(part.file_data);
      out.push({ type: "file", name: part.filename ?? null, ...(decoded ?? { mime: null, bytes: 0, sha256: null }) });
    } else if (part.type === "document" && part.source?.type === "base64") {
      const decoded = decodeBase64(part.source.media_type, part.source.data);
      out.push({ type: "file", name: part.title ?? null, ...(decoded ?? { mime: null, bytes: 0, sha256: null }) });
    } else {
      out.push({ type: String(part.type ?? "unknown") });
    }
  }
  return out;
}

/** Each `user` turn's normalised parts (text and binary alike, in wire order), for OpenAI and Anthropic request bodies. */
export function userPartsOf(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  return messages.filter((m) => m?.role === "user").map((m) => contentParts(m.content));
}

/** Every binary part (`image` or `file`) carried in `body.messages`, in wire order. */
export function binaryPartsOf(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  return messages.flatMap((m) => contentParts(m?.content)).filter((p) => p.type === "image" || p.type === "file");
}

/** The system text and the user messages of a call, as strings (either protocol; drops binary parts — use `userPartsOf`/`binaryPartsOf` for those). */
function textsOf(body) {
  const flat = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => c?.text ?? "").join("") : "");
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const system = [flat(body?.system), ...messages.filter((m) => m?.role === "system" || m?.role === "developer").map((m) => flat(m.content))].join("\n");
  const user = messages.filter((m) => m?.role === "user").map((m) => flat(m.content)).join("\n");
  return { system, user };
}

/** `"review"` or `"hearsay"` for a call of the memory feature (by its system text), else null. */
const memoryKindOf = (body) => {
  const { system } = textsOf(body);
  return Object.keys(MEMORY_MARKS).find((kind) => system.includes(MEMORY_MARKS[kind])) ?? null;
};

/**
 * `text` with each `{{m1}}` (`{{f2}}`…) as the model copies a citation: that number as the service's tools write it,
 * `〔m1〕`, when the call was sent it; left as it is when the call was sent none.
 */
const withTokens = (text, body) => {
  if (!text.includes("{{")) return text;
  const sent = JSON.stringify(body ?? null);
  return text.replace(/\{\{([mf][1-9][0-9]*)\}\}/g, (whole, number) => (sent.includes(`〔${number}〕`) ? `〔${number}〕` : whole));
};

/** One server-sent event: an `event:` line when named, then the JSON as `data:`. */
const sse = (data, event) => `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;

/** The frames of an OpenAI Chat Completions stream. */
function openaiFrames(model, usage) {
  const chunk = (delta, finish = null) =>
    sse({ id: "chatcmpl-e2e", object: "chat.completion.chunk", created: 1_700_000_000, model, choices: [{ index: 0, delta, finish_reason: finish }] });
  return {
    head: () => chunk({ role: "assistant", content: "" }),
    // (Chat Completions has no thinking the service reads: a step's reasoning is not sent on this protocol.)
    reasoning: () => "",
    text: (d) => chunk({ content: d }),
    // One tool call, streamed as the real protocol does: its id and name, then its input's JSON in pieces.
    tool: (call, index) =>
      chunk({ tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: "" } }] }) +
      chunks(call.args, 8)
        .map((piece) => chunk({ tool_calls: [{ index, function: { arguments: piece } }] }))
        .join(""),
    end: (calls = 0) =>
      chunk({}, calls > 0 ? "tool_calls" : "stop") +
      sse({
        id: "chatcmpl-e2e",
        object: "chat.completion.chunk",
        created: 1_700_000_000,
        model,
        choices: [],
        usage: { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output },
      }) +
      sse("[DONE]"),
  };
}

/** The frames of an Anthropic Messages stream: thinking (block 0) when there is reasoning, then the text. */
function anthropicFrames(model, usage) {
  const ev = (type, fields = {}) => sse({ type, ...fields }, type);
  let index = -1;
  let open = null;
  const start = (kind) => {
    let out = open ? ev("content_block_stop", { index }) : "";
    index += 1;
    open = kind;
    out += ev("content_block_start", { index, content_block: kind === "thinking" ? { type: "thinking", thinking: "", signature: "" } : { type: "text", text: "" } });
    return out;
  };
  return {
    head: () =>
      ev("message_start", {
        message: { id: "msg_e2e", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage.input, output_tokens: 1 } },
      }),
    reasoning: (d) => (open === "thinking" ? "" : start("thinking")) + ev("content_block_delta", { index, delta: { type: "thinking_delta", thinking: d } }),
    text: (d) =>
      (open === "text" ? "" : (open === "thinking" ? ev("content_block_delta", { index, delta: { type: "signature_delta", signature: "c2lnbmF0dXJl" } }) : "") + start("text")) +
      ev("content_block_delta", { index, delta: { type: "text_delta", text: d } }),
    tool: (call) => {
      let out = open === "thinking" ? ev("content_block_delta", { index, delta: { type: "signature_delta", signature: "c2lnbmF0dXJl" } }) : "";
      out += open ? ev("content_block_stop", { index }) : "";
      index += 1;
      open = "tool_use";
      out += ev("content_block_start", { index, content_block: { type: "tool_use", id: call.id, name: call.name, input: {} } });
      for (const piece of chunks(call.args, 8)) out += ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: piece } });
      return out;
    },
    end: (calls = 0) =>
      (open ? ev("content_block_stop", { index }) : "") +
      ev("message_delta", { delta: { stop_reason: calls > 0 ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: usage.output } }) +
      ev("message_stop"),
  };
}

/**
 * The stub's server. Each streaming call takes the next scripted step (or the default reply) when it arrives:
 * `{text (each `{{m1}}` in it the token of that number the call was sent, as a model copies one: `withTokens`),
 * reasoning?, chunkSize? (code points, default 4), delayMs? (before each piece), waitMs? (once, after the stream's head and
 * before its first piece), usage? ({input, output} tokens), status? (answer with this HTTP error instead), hang?
 * (after the text, hold until released or until the caller goes), toolCalls? (`[{name, input, id?}]`: the round ends in these
 * calls after its text — the service runs them and calls again, taking the next step), message? (with `status`: the error's text)}`.
 * Every request is recorded: method, path, the Authorization / x-api-key it carried, its JSON body, and whether the
 * caller went away before the answer ended.
 */
export function startModelStub() {
  let requests = [];
  let queue = [];
  /** Calls holding (`hang`), oldest first: `release(text)` goes on with `text` and ends the answer. */
  let held = [];
  /**
   * What memory calls answer (control `memory`): `{kind, when, step}`; a call of that kind whose user message contains `when`
   * takes the first such rule once. Memory calls never take a step of `queue` and are not among `calls()`: a review or a hearsay
   * call comes some time after a reply, and must not eat what a spec scripted for the next reply.
   */
  let memoryRules = [];

  async function stream(req, res, record, step, protocol) {
    const usage = step.usage ?? DEFAULT_USAGE;
    const frames = (protocol === "anthropic" ? anthropicFrames : openaiFrames)(record.body?.model ?? "stub", usage);
    const size = step.chunkSize ?? 4;
    const delay = step.delayMs ?? 0;
    let gone = false;
    res.on("close", () => {
      if (!res.writableFinished) {
        gone = true;
        record.aborted = true;
      }
    });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(frames.head());
    if (step.waitMs > 0) await sleep(step.waitMs);
    const emit = async (kind, text) => {
      for (const piece of chunks(text, size)) {
        if (gone) return;
        if (delay > 0) await sleep(delay);
        if (gone) return;
        const frame = frames[kind](piece);
        if (frame) res.write(frame);
      }
    };
    await emit("reasoning", step.reasoning ?? "");
    await emit("text", withTokens(step.text ?? "", record.body));
    if (step.hang) {
      const rest = await new Promise((resolve) => {
        const hold = { record, release: resolve };
        held.push(hold);
        res.on("close", () => resolve(null));
      });
      held = held.filter((h) => h.record !== record);
      if (gone) return;
      if (rest === null) {
        // (Cut off by a reset: the stream ends broken at once rather than idling until the service gives up on it.)
        res.destroy();
        return;
      }
      await emit("text", rest);
    }
    if (gone) return;
    const calls = (step.toolCalls ?? []).map((c, i) => ({ id: c.id ?? `call_e2e_${i + 1}`, name: c.name, args: JSON.stringify(c.input ?? {}) }));
    calls.forEach((c, i) => res.write(frames.tool(c, i)));
    res.end(frames.end(calls.length));
  }

  const server = http.createServer((req, res) => {
    const parts = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(parts).toString("utf8");
      let body = null;
      try {
        body = raw === "" ? null : JSON.parse(raw);
      } catch {
        body = raw;
      }
      const path = (req.url ?? "").split("?")[0];
      const record = {
        at: Date.now(),
        method: req.method,
        path,
        authorization: req.headers.authorization ?? req.headers["x-api-key"] ?? null,
        body,
        userParts: userPartsOf(body),
        binaryParts: binaryPartsOf(body),
        aborted: false,
      };
      requests.push(record);
      if (req.method === "GET" && path.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: STUB_MODELS.map((id) => ({ id, object: "model", created: 0, owned_by: makerOf(id) })) }));
        return;
      }
      const protocol = req.method === "POST" && path.endsWith("/chat/completions") ? "openai" : req.method === "POST" && path.endsWith("/messages") ? "anthropic" : null;
      // 检测接口's probes (app/service src/providers/probe.ts `PROBES`): one call, not streamed. Chat and Messages answer what the
      // service counts as present there; Responses and Gemini, which the stub does not serve, a 404. None takes a scripted step,
      // and none is among `calls()` (`probes()` lists them).
      if (req.method === "POST" && isProbe(path, body)) {
        record.probe = true;
        if (!protocol) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end('{"error":{"message":"no such endpoint"}}');
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(protocol === "openai" ? PROBE_ANSWERS.openai(body.model) : PROBE_ANSWERS.anthropic(body.model)));
        return;
      }
      if (!protocol) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end('{"error":{"message":"no such endpoint"}}');
        return;
      }
      const greeting = textsOf(body);
      if (greeting.system.includes(GREETING_MARK) && greeting.user === GREETING_ALONE) {
        record.greeting = true;
        stream(req, res, record, { text: GREETING_REPLY }, protocol).catch(() => res.destroy());
        return;
      }
      if (greeting.system.includes(HELLO_MARK) && greeting.user === GREETING_ALONE) {
        record.greeting = true;
        stream(req, res, record, { text: HELLO_REPLY }, protocol).catch(() => res.destroy());
        return;
      }
      if (greeting.system.includes(CONFIRMED_MARK) && greeting.user.endsWith(CONFIRMED_ALONE)) {
        record.confirmed = true;
        stream(req, res, record, { text: CONFIRMED_REPLY }, protocol).catch(() => res.destroy());
        return;
      }
      if (greeting.user.includes(OWN_WORDS_ASK)) {
        record.ownWords = true;
        stream(req, res, record, { text: OWN_WORDS_REPLY }, protocol).catch(() => res.destroy());
        return;
      }
      const memoryKind = req.method === "POST" ? memoryKindOf(body) : null;
      if (memoryKind) {
        record.memory = memoryKind;
        const user = textsOf(body).user;
        const at = memoryRules.findIndex((r) => r.kind === memoryKind && user.includes(r.when));
        const rule = at >= 0 ? memoryRules.splice(at, 1)[0] : null;
        stream(req, res, record, rule?.step ?? { text: MEMORY_DEFAULTS[memoryKind] }, protocol).catch(() => res.destroy());
        return;
      }
      const step = queue.shift() ?? { text: DEFAULT_REPLY };
      if (step.status) {
        res.writeHead(step.status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: step.message ?? "scripted failure", type: "e2e", code: null } }));
        return;
      }
      stream(req, res, record, step, protocol).catch(() => res.destroy());
    });
  });

  /** What the control endpoint's `/stub/<name>` does with its JSON body; answers JSON. */
  function control(name, body) {
    switch (name) {
      case "reset":
        // A call still holding from an earlier test is cut off: it can never answer anyone later.
        for (const hold of held) hold.release(null);
        held = [];
        queue = [];
        memoryRules = [];
        requests = [];
        return { ok: true };
      case "script":
        queue.push(...(body?.steps ?? []));
        return { pending: queue.length };
      case "memory":
        memoryRules.push({ kind: body.kind, when: String(body.when ?? ""), step: { text: body.text, ...(body.options ?? {}) } });
        return { rules: memoryRules.length };
      case "release": {
        const hold = held.shift();
        if (!hold) throw new Error("no call is holding");
        hold.release(body?.text ?? "");
        return { ok: true };
      }
      case "state":
        return { requests, pending: queue.length, holding: held.length };
      default:
        throw new Error(`unknown stub command ${name}`);
    }
  }

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        /** `http://127.0.0.1:<port>/v1`: a site model's or a provider's base URL. */
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        control,
        close: () => {
          for (const hold of held) hold.release(null);
          server.closeAllConnections();
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

// --- what a test does with it (through the control endpoint) ------------------------------------------------------

const call = (name, body) => controlCall(`stub/${name}`, body);

export const modelStub = {
  /** The stub's base URL (`http://127.0.0.1:<port>/v1`), for a person's own provider. */
  get baseUrl() {
    if (!process.env.E2E_STUB_URL) throw new Error("the model stub runs only in the local suite");
    return process.env.E2E_STUB_URL;
  },
  /** Forgets every script and recorded request, and cuts off any call still holding (each test starts so). */
  reset: () => call("reset"),
  /** The next streaming calls answer with these steps, in order (see `startModelStub`). */
  script: (...steps) => call("script", { steps }),
  /** The next call answers `text` (options as a step's). */
  reply: (text, options = {}) => call("script", { steps: [{ text, ...options }] }),
  /** The next call streams `text`, then holds until `release()` (or until the service stops it). */
  hangAfter: (text, options = {}) => call("script", { steps: [{ text, hang: true, ...options }] }),
  /**
   * The next call is a round of tool calls: it says `options.text` first when given (what a reply says before it looks
   * something up: its acknowledgement), then calls `calls` (`[{name, input}]`, in order); the service runs them and
   * makes its next call, which takes the next step. Other options as a step's (`usage`, `hang`: hold after the text,
   * before the calls, until `release()`…).
   */
  callTools: (calls, options = {}) => call("script", { steps: [{ text: "", ...options, toolCalls: calls }] }),
  /**
   * The next call is one an upstream refuses because of its tools (HTTP 400 naming them): the service asks again without
   * them, and that call takes the next step.
   */
  rejectTools: () => call("script", { steps: [{ status: 400, message: "this model does not support tools" }] }),
  /** The oldest holding call goes on with `text` and ends. */
  release: (text = "") => call("release", { text }),
  /** `{requests, pending, holding}`. */
  state: () => call("state"),
  /**
   * The streaming calls received so far (model calls, not model lists, not the memory feature's, a greeting, a proposal's confirmation,
   * the call asking a bare card for its words, nor a probe), oldest first.
   */
  async calls() {
    return (await call("state")).requests.filter((r) => r.method === "POST" && !r.memory && !r.greeting && !r.confirmed && !r.ownWords && !r.probe);
  },
  /** 检测接口's probes received so far, oldest first: `[path, model]`. */
  async probes() {
    return (await call("state")).requests.filter((r) => r.probe).map((r) => [r.path, r.body.model]);
  },
  /**
   * The calls of the memory feature so far, oldest first: `kind` "review" or "hearsay" (all when omitted). Each is a recorded
   * request (`body`: the call as sent).
   */
  async memoryCalls(kind) {
    return (await call("state")).requests.filter((r) => r.memory && (kind === undefined || r.memory === kind));
  },
  /**
   * A call of kind "review" or "hearsay" whose user message contains `when` answers `text` (once). Anything else of that kind
   * answers nothing worth keeping (`{"ops":[]}` / `{"entries":[],"drop":[]}`).
   */
  memoryAnswer: (kind, when, text, options = {}) => call("memory", { kind, when, text, options }),
  /**
   * Waits until no streaming call has arrived for `ms`; resolves with how many arrived while it waited. For the suites that turn the
   * Agent social switch on: at the switch-on the persona aid reads EVERY persona that exists once (the service's own rule: 10 owners
   * a poll, a poll every 5 s), and by then the suite has made a few hundred Agents. Each read is a model call that is counted among
   * `calls()` and takes the next scripted step: a spec that counts calls, or scripts a reply, while that backlog is still being read
   * is counting the backlog's (fix round 4: `social.spec.mjs` saw 18 calls where it waited for 11).
   */
  async quiet(ms = 12_000, timeout = 300_000) {
    const started = Date.now();
    const first = (await call("state")).requests.length;
    let seen = first;
    let since = Date.now();
    while (Date.now() - since < ms) {
      if (Date.now() - started > timeout) throw new Error(`the model stub was never quiet for ${ms} ms (${seen - first} calls in ${timeout} ms)`);
      await new Promise((r) => setTimeout(r, 500));
      const now = (await call("state")).requests.length;
      if (now !== seen) {
        seen = now;
        since = Date.now();
      }
    }
    return seen - first;
  },
  /** Waits until `n` calls are holding. */
  async holding(n = 1) {
    await expect.poll(async () => (await call("state")).holding, { message: `${n} model call(s) holding`, timeout: 20_000 }).toBe(n);
  },
  /** Waits until `n` streaming calls have been received in all; resolves with them. */
  async waitForCalls(n) {
    await expect.poll(async () => (await modelStub.calls()).length, { message: `${n} model call(s) received`, timeout: 20_000 }).toBe(n);
    return modelStub.calls();
  },
};
