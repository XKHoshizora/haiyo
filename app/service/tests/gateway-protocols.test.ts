import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROTOCOLS, REASONING_LEVELS, type Protocol } from "../src/config.ts";
import { createModelGateway, MAX_REMEMBERED_UPSTREAMS, MAX_SENDS, ModelError, REASONING_PARAMS, Refusals, ROUTE_MEMORY_MS, type ModelCall, type ModelEvent } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { pick as catalogueEntry } from "./helpers/catalog.ts";
import { takesAudio } from "../src/models/audio.ts";
import { isOpenAIModel } from "../src/providers/hints.ts";
import { CALL_ATTACHMENT_MAX_BYTES } from "../src/agents/runtime/context.ts";
import { PNG } from "./helpers/agents.ts";
import {
  answerCanned,
  cannedStream,
  CANNED_REASONING,
  CANNED_REASONING_USAGE,
  CANNED_TEXT,
  CANNED_USAGE,
  protocolStub,
  STUB_MODEL,
  type ProtocolStub,
  type StubRequest,
} from "./helpers/models.ts";

/**
 * The model gateway against a local stub of each protocol's streaming endpoint (real wire formats, parsed by the AI
 * SDK), reached through the address guard with `allowInsecureLocal`.
 */

const KEY = "sk-stub-0123456789abcdef";
const SYSTEM = "You are a stub's Agent.";
const PDF = Buffer.from("%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n");
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

let stub: ProtocolStub;
beforeAll(async () => {
  stub = await protocolStub();
});
afterAll(async () => {
  await stub.close();
});
beforeEach(() => stub.reset());

const gateway = createModelGateway({ calls: createSlots(64), allowInsecureLocal: true });

function call(protocol: Protocol, over: Partial<ModelCall> = {}): ModelCall {
  return {
    protocol,
    baseUrl: stub.baseUrl,
    apiKey: KEY,
    model: STUB_MODEL,
    system: SYSTEM,
    messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
    reasoning: "none",
    maxOutputTokens: 256,
    signal: new AbortController().signal,
    ...over,
  };
}

async function collect(events: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const out: ModelEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

const deltas = (events: ModelEvent[], type: "text" | "reasoning") =>
  events.flatMap((e) => (e.type === type ? [e.delta] : []));

/** The one request the stub received. */
function onlyRequest() {
  expect(stub.requests).toHaveLength(1);
  return stub.requests[0]!;
}

/** Where each protocol's streaming request goes, below the baseUrl `http://127.0.0.1:<port>/v1`. */
const PATH: Record<Protocol, string> = {
  openai_chat: "/v1/chat/completions",
  openai_responses: "/v1/responses",
  anthropic: "/v1/messages",
  gemini: `/v1/models/${STUB_MODEL}:streamGenerateContent?alt=sse`,
};

/** How each protocol presents the key. */
const KEY_HEADERS: Record<Protocol, Record<string, string>> = {
  openai_chat: { authorization: `Bearer ${KEY}` },
  openai_responses: { authorization: `Bearer ${KEY}` },
  anthropic: { "x-api-key": KEY, "anthropic-version": "2023-06-01" },
  gemini: { "x-goog-api-key": KEY },
};

describe("a PDF the upstream refuses", () => {
  const line = "[文件：a.pdf]（没打开）";
  const pdf = { type: "file" as const, mime: "application/pdf" as const, name: "a.pdf", data: Buffer.from("%PDF-1.7 broken"), pages: 1, instead: line };
  const messages: ModelCall["messages"] = [{ role: "user", parts: [{ type: "text", text: "看看" }, pdf] }];
  const tools = [{ name: "search", description: "lookup", parameters: { type: "object", properties: {} } }];
  /** Whether a request carried the file, and whether the line in its place. */
  const carried = () => stub.requests.map((r) => [r.raw.includes(b64(pdf.data)), r.raw.includes("没打开")]);
  /** Refuses the first `times` requests so; the rest are answered. */
  const refuse = (times: number, status: number, error: unknown) =>
    stub.answer((req, res) => {
      if (stub.requests.length > times) return answerCanned(req, res);
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error }));
    });
  const asked = async (request: ModelCall) => {
    const seen: boolean[] = [];
    const events = await collect(gateway.stream({ ...request, onPdfsOmitted: (before) => seen.push(before) }));
    return { seen, end: events.at(-1) };
  };

  it.each([
    ["openai_chat", 400, { message: "Failed to extract text from file", type: "invalid_request_error" }],
    ["openai_responses", 413, { message: "Request Entity Too Large" }],
    ["anthropic", 400, { type: "invalid_request_error", message: "The PDF specified was not valid." }],
    ["anthropic", 400, { type: "invalid_request_error", message: "prompt is too long: 210000 tokens > 200000 maximum" }],
    ["gemini", 400, { code: 400, status: "INVALID_ARGUMENT", message: "The document has no pages." }],
    // A relay that hides why.
    ["openai_chat", 422, { message: "the upstream provider rejected the request" }],
  ] as const)("is asked for once more without it, its line in its place, with the same tools (%s %i %j)", async (protocol, status, error) => {
    refuse(1, status, error);
    const { seen, end } = await asked(call(protocol, { upstreamId: `pdf ${protocol} ${error.message}`, messages, tools }));
    expect(end).toMatchObject({ type: "finish", truncated: false });
    expect(end).not.toHaveProperty("toolsRefused");
    expect(carried()).toEqual([[true, false], [false, true]]);
    expect(seen).toEqual([false]);
  });

  it("is not asked for a third time, and a failure that is no refusal of the request is not asked for again without it", async () => {
    refuse(9, 400, { message: "Invalid PDF" });
    await expect(asked(call("openai_chat", { upstreamId: "pdf-twice", messages }))).rejects.toMatchObject({ name: "ModelError" });
    expect(carried()).toEqual([[true, false], [false, true]]);
    for (const status of [401, 429, 500]) {
      stub.reset();
      refuse(9, status, { message: "Invalid PDF" });
      await expect(asked(call("openai_chat", { upstreamId: `pdf-${status}`, messages }))).rejects.toMatchObject({ name: "ModelError" });
      expect(carried()).toEqual([[true, false]]);
    }
    // What the vendor refuses for its content is refused without the file too.
    stub.reset();
    refuse(9, 400, { code: "data_inspection_failed", message: "Input data may contain inappropriate content." });
    await expect(asked(call("openai_chat", { upstreamId: "pdf-content", messages }))).rejects.toMatchObject({ code: "content_refused" });
    expect(carried()).toEqual([[true, false]]);
  });

  it("leaves with the last request when nothing said what was refused, after an earlier reply's tool use was; a later round says it was seen", async () => {
    const id = "0123456789abcdef012345";
    const replayed: ModelCall["messages"] = [
      { role: "user", parts: [{ type: "text", text: "Hi" }] },
      { role: "assistant", parts: [{ type: "tool-call", id, name: "search", input: {} }] },
      { role: "tool", parts: [{ type: "tool-result", id, name: "search", output: { note: "seen" } }] },
      { role: "assistant", parts: [{ type: "text", text: "Done." }] },
      ...messages,
    ];
    const vague = { message: "the upstream provider rejected the request" };
    refuse(2, 400, vague);
    const hinted = call("anthropic", { upstreamId: "pdf-last", messages: replayed, tools, system: "stays, moves", cachePrefix: { system: 5, turns: 4 } });
    expect((await asked(hinted)).end).toMatchObject({ type: "finish" });
    expect(stub.requests.map((r) => r.raw.includes("tool_result"))).toEqual([true, true, false]);
    expect(carried()).toEqual([[true, false], [true, false], [false, true]]);
    stub.reset();
    refuse(1, 400, { message: "prompt is too long" });
    const steps = [{ assistant: [{ role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "search", input: {} }] }], results: [{ id: "c1", name: "search", output: "ok" }] }];
    expect(await asked(call("openai_chat", { upstreamId: "pdf-round", messages, tools, steps }))).toMatchObject({ seen: [true], end: { type: "finish" } });
    expect(carried()).toEqual([[true, false], [false, true]]);
  });
});

describe("audio on the wire", () => {
  const data = Buffer.from([0, 251, 255, 1]);
  const clip = (mime: string) => ({ type: "audio" as const, mime, data, label: "〔文件〕（仅收到文件名）", windowTokens: 10, billableTokens: 20 });
  const model = catalogueEntry("takes audio", (e) => e.audioIn === true).id;
  const messages: ModelCall["messages"] = [{ role: "user", parts: [clip("audio/mpeg")] }];
  const tools = [{ name: "search", description: "lookup", parameters: { type: "object", properties: {} } }];

  it("sends exactly the Responses audio URL at each position and leaves neighbouring text alone", async () => {
    const parts = [clip("audio/mpeg"), { type: "text" as const, text: "input_audio" }, clip("audio/mp4")];
    await collect(gateway.stream(call("openai_responses", { messages: [{ role: "user", parts }], tools })));
    const req = onlyRequest();
    const expected = '[{"type":"input_audio","audio_url":"data:audio/mpeg;base64,APv/AQ=="},{"type":"input_text","text":"input_audio"},{"type":"input_audio","audio_url":"data:audio/mp4;base64,APv/AQ=="}]';
    expect(req.raw.includes(expected)).toBe(true);
    expect(req.raw.includes("input_file")).toBe(false);
    expect(req.body.tools.length).toBe(1);
  });

  it("lets Chat encode wav and mp3 and Gemini carry the original MIME and bytes", async () => {
    for (const [mime, format] of [["audio/wav", "wav"], ["audio/mpeg", "mp3"]] as const) {
      await collect(gateway.stream(call("openai_chat", { messages: [{ role: "user", parts: [clip(mime)] }] })));
      expect(onlyRequest().raw.includes(JSON.stringify({ type: "input_audio", input_audio: { data: b64(data), format } }))).toBe(true);
      stub.reset();
    }
    await collect(gateway.stream(call("gemini", { messages })));
    const inline = onlyRequest().body.contents.at(-1).parts[0].inlineData;
    expect(inline?.mimeType === "audio/mpeg" && inline.data === b64(data)).toBe(true);
  });

  it.each([
    [400, "model_not_supported", "This model does not support audio input"],
    [400, "model_not_supported", "This model does not support the audio modality."],
    [404, "unsupported_model", "The input modality AUDIO is not available for this model."],
    [422, "invalid_argument", "Unsupported input modality: AUDIO"],
    [400, "model_not_supported", "Input modality: audio"],
    [400, "invalid_value", "Invalid 'messages[0]'. Content blocks are expected to be either text or image_url type."],
  ] as const)("retries a refusal of the audio modality with the same model and tools and learns just this route (%i %s: %s)", async (status, code, message) => {
    // (An upstream of its own for each case: what one refusal taught must not answer for the next.)
    const request = call("openai_chat", { upstreamId: `media ${message}`, model, messages, tools });
    expect(takesAudio(request)).toBe(true);
    const reasons: string[] = [];
    stub.answer((req, res) => {
      if (stub.requests.length > 1) return answerCanned(req, res);
      res.writeHead(status).end(JSON.stringify({ error: { code, message, tools: [] } }));
    });
    const events = await collect(gateway.stream({ ...request, onAudioOmitted: (reason) => reasons.push(reason) }));
    expect(events.at(-1)?.type).toBe("finish");
    expect(events.at(-1)).not.toHaveProperty("toolsRefused");
    expect(reasons).toEqual(["no_audio"]);
    expect(stub.requests.every((r) => r.body.model === model)).toBe(true);
    expect(stub.requests.map((r) => [r.raw.includes("input_audio"), r.raw.includes("仅收到文件名"), r.body.tools?.length])).toEqual([[true, false, 1], [false, true, 1]]);
    expect(takesAudio(request)).toBe(false);
    expect(takesAudio({ ...request, upstreamId: "elsewhere" })).toBe(true);
    expect(takesAudio({ ...request, protocol: "gemini" })).toBe(true);
    expect(takesAudio({ ...request, model: catalogueEntry("also hears", (e) => e.audioIn === true && e.id !== model).id })).toBe(true);
  });

  it.each([
    { code: "unknown_parameter", param: "input[1].content[0].audio_url" },
    { code: "unknown_parameter", message: "Unknown parameter: 'input[1].content[0].audio_url'." },
    { type: "invalid_request_error", message: "Unrecognized field 'input_audio'." },
  ])("Responses rejecting the submitted audio field leaves the tools and the file name on its retry (case %#)", async (error) => {
    // A model kept on Responses has no Chat route to return to. The same diagnosis that sends
    // a visiting request home must still buy this one a reply, even with no prose beside param.
    const model = catalogueEntry("an OpenAI model that listens", (e) => e.lab === "openai" && e.audioIn === true).id;
    const request = call("openai_responses", { upstreamId: "audio-field", model, messages, tools });
    const reasons: string[] = [];
    stub.answer((req, res) => {
      if (stub.requests.length > 1) return answerCanned(req, res);
      res.writeHead(400).end(JSON.stringify({ error }));
    });
    const events = await collect(gateway.stream({ ...request, onAudioOmitted: (reason) => reasons.push(reason) }));
    expect(events.at(-1)?.type).toBe("finish");
    expect(reasons).toEqual(["no_audio"]);
    expect(stub.requests.map((r) => [r.raw.includes("input_audio"), r.body.tools?.length])).toEqual([[true, 1], [false, 1]]);
    expect(takesAudio(request)).toBe(false);
  });

  it("an unrelated bad parameter alongside an echo of the audio field leaves a recording alone", async () => {
    const request = call("openai_responses", { upstreamId: "another-field", model, messages });
    stub.answer((_req, res) => {
      res.writeHead(400).end(JSON.stringify({ error: { code: "unknown_parameter", param: "store", request: { audio_url: true } } }));
    });
    await expect(collect(gateway.stream(request))).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(stub.requests).toHaveLength(1);
  });

  it("checks the entire encoded request before dispatch even when the audio alone fits", async () => {
    // Leave just four bytes for the rest of the request. Only the adapter knows the exact
    // size with the instructions, the tools and its own framing in place.
    const sound = { ...clip("audio/mpeg"), data: Buffer.alloc((CALL_ATTACHMENT_MAX_BYTES - 4) * 3 / 4) };
    const request = call("gemini", { upstreamId: "media-size", model, tools, messages: [{ role: "user", parts: [sound] }] });
    const reasons: string[] = [];
    const events = await collect(gateway.stream({ ...request, onAudioOmitted: (reason) => {
      expect(stub.requests.length).toBe(0);
      reasons.push(reason);
    } }));
    expect(events.at(-1)?.type).toBe("finish");
    expect(reasons).toEqual(["audio_size"]);
    expect(stub.requests.length).toBe(1);
    expect(onlyRequest().raw.includes("inlineData")).toBe(false);
    expect(onlyRequest().raw.includes("仅收到文件名")).toBe(true);
    expect(takesAudio(request)).toBe(true);
  });

  it("drops a refused thinking switch on the label retry and keeps the label and tools; its answer teaches the switch, not the recording", async () => {
    const request = call("openai_chat", { upstreamId: "media-thinking", model, messages, tools, thinkingSwitch: true });
    const reasons: string[] = [];
    stub.answer((req, res) => {
      if (stub.requests.length > 2) return answerCanned(req, res);
      const message = stub.requests.length === 1 ? "Audio input is not supported" : "Unknown parameter: thinking";
      res.writeHead(400).end(JSON.stringify({ error: { message } }));
    });
    const events = await collect(gateway.stream({ ...request, onAudioOmitted: (reason) => reasons.push(reason) }));
    expect(events.at(-1)?.type).toBe("finish");
    expect(reasons).toEqual(["no_audio"]);
    expect(stub.requests.map((r) => [r.raw.includes("input_audio"), r.raw.includes("仅收到文件名"), "thinking" in r.body, r.body.tools?.length])).toEqual([
      [true, false, true, 1], [false, true, true, 1], [false, true, false, 1],
    ]);
    // Only the last request's one change answered: the switch is left out from now on, and the recording is not taken for refused.
    expect(takesAudio(request)).toBe(true);
    stub.reset();
    expect((await collect(gateway.stream({ ...request, messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }] }))).at(-1)?.type).toBe("finish");
    expect(onlyRequest().body).not.toHaveProperty("thinking");
  });

  it("a second refusal of audio cannot drop a tool or condemn the model after the clip is gone", async () => {
    const request = call("openai_chat", { upstreamId: "media-twice", model, messages, tools });
    stub.answer((_req, res) => {
      res.writeHead(400).end(JSON.stringify({ error: { code: "model_not_supported", message: "Audio input is not supported", tools: [] } }));
    });
    await expect(collect(gateway.stream(request))).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(stub.requests.length).toBe(2);
    expect(takesAudio(request)).toBe(true);
  });

  it.each(["invalid audio data", "audio file too large", "unsupported audio format"])("a bad clip teaches nothing and costs no tool when the error says %s", async (message) => {
    const request = call("openai_chat", { upstreamId: "bad-clip", model, messages, tools });
    stub.answer((req, res) => {
      if (stub.requests.length > 1) return answerCanned(req, res);
      res.writeHead(422).end(JSON.stringify({ error: { message, tools: [] } }));
    });
    await collect(gateway.stream(request));
    expect(stub.requests.map((r) => [r.raw.includes("input_audio"), r.body.tools?.length])).toEqual([[true, 1], [false, 1]]);
    expect(takesAudio(request)).toBe(true);
  });

  it("a streamed delta ends the chance to retry even when the next event rejects audio", async () => {
    const request = call("openai_chat", { upstreamId: "late", model, messages, tools });
    const error = { error: { message: "audio input is not supported", type: "invalid_request_error", code: "model_not_supported", param: null } };
    stub.answer(streaming(chatChunk({ content: "ok" }) + "data: " + JSON.stringify(error) + "\n\ndata: [DONE]\n\n"));
    const events = gateway.stream(request)[Symbol.asyncIterator]();
    expect((await events.next()).value.type).toBe("text");
    await expect(events.next()).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(stub.requests.length).toBe(1);
    expect(takesAudio(request)).toBe(true);
  });

  it("never retries an ambiguous mention and never learns from a failed retry", async () => {
    const request = call("openai_chat", { upstreamId: "busy", model, messages, tools });
    for (const [message, count] of [["invalid request with audio", 1], ["unknown parameter, audio format is wav", 1], ["audio input is not supported", 2]] as const) {
      stub.reset();
      stub.answer((_req, res) => { res.writeHead(400).end(JSON.stringify({ error: { type: "invalid_request_error", message } })); });
      await expect(collect(gateway.stream(request))).rejects.toMatchObject({ code: "provider_unavailable" });
      expect(stub.requests.length).toBe(count);
      expect(takesAudio(request)).toBe(true);
    }
  });
});

describe.each(PROTOCOLS)("%s", (protocol) => {
  it("reports what came from a cache and what was written to one as parts of the whole input", async () => {
    const stream = cannedStream(protocol, "text")
      .replace('"prompt_tokens":11', '"prompt_tokens":11,"prompt_tokens_details":{"cached_tokens":5}')
      .replace('"cached_tokens":0', '"cached_tokens":5')
      .replace('"input_tokens":11,"output_tokens":1', '"input_tokens":11,"cache_read_input_tokens":5,"cache_creation_input_tokens":3,"output_tokens":1')
      .replace('"promptTokenCount":11', '"promptTokenCount":11,"cachedContentTokenCount":5');
    stub.answer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(stream);
    });
    const finish = (await collect(gateway.stream(call(protocol)))).at(-1);
    expect(finish?.type === "finish" && finish.usage).toEqual({
      inputTokens: protocol === "anthropic" ? 19 : 11, outputTokens: 7, cachedInputTokens: 5, ...(protocol === "anthropic" ? { cacheWriteTokens: 3 } : {}),
    });
  });

  it("streams the canned answer as text deltas, then one finish with the canned usage", async () => {
    const events = await collect(gateway.stream(call(protocol)));
    expect(deltas(events, "text").join("")).toBe(CANNED_TEXT);
    expect(deltas(events, "text").length).toBeGreaterThan(1);
    expect(deltas(events, "reasoning")).toEqual([]);
    expect(events.at(-1)).toEqual({ type: "finish", usage: protocol === "openai_responses" ? { ...CANNED_USAGE, cachedInputTokens: 0 } : CANNED_USAGE, truncated: false, toolCalls: [], assistant: expect.anything() });
    expect(events.filter((e) => e.type === "finish")).toHaveLength(1);
  });

  it("sends to the protocol's path, with the key in the protocol's header and nowhere in the URL", async () => {
    await collect(gateway.stream(call(protocol)));
    const req = onlyRequest();
    expect(req.method).toBe("POST");
    expect(req.path).toBe(PATH[protocol]);
    expect(req.headers).toMatchObject(KEY_HEADERS[protocol]);
    expect(req.path).not.toContain(KEY);
  });

  it("carries the system text, an earlier assistant turn, an image, a PDF and the output limit in the protocol's shape", async () => {
    await collect(
      gateway.stream(
        call(protocol, {
          messages: [
            {
              role: "user",
              parts: [
                { type: "text", text: "Look at these" },
                { type: "image", mime: "image/png", data: PNG },
                { type: "file", mime: "application/pdf", name: "notes.pdf", data: PDF },
              ],
            },
            { role: "assistant", parts: [{ type: "text", text: "An earlier answer" }] },
            { role: "user", parts: [{ type: "text", text: "And now?" }] },
          ],
        }),
      ),
    );
    const { body } = onlyRequest();
    const image = `data:image/png;base64,${b64(PNG)}`;
    const pdf = `data:application/pdf;base64,${b64(PDF)}`;
    switch (protocol) {
      case "openai_chat":
        expect(body).toMatchObject({ model: STUB_MODEL, stream: true, max_tokens: 256 });
        expect(body.messages).toEqual([
          { role: "system", content: SYSTEM },
          {
            role: "user",
            content: [
              { type: "text", text: "Look at these" },
              { type: "image_url", image_url: { url: image } },
              { type: "file", file: { filename: "notes.pdf", file_data: pdf } },
            ],
          },
          { role: "assistant", content: "An earlier answer" },
          { role: "user", content: "And now?" },
        ]);
        break;
      case "openai_responses":
        expect(body).toMatchObject({ model: STUB_MODEL, stream: true, max_output_tokens: 256 });
        expect(body.input).toEqual([
          { role: "system", content: SYSTEM },
          {
            role: "user",
            content: [
              { type: "input_text", text: "Look at these" },
              { type: "input_image", image_url: image },
              { type: "input_file", filename: "notes.pdf", file_data: pdf },
            ],
          },
          { role: "assistant", content: "An earlier answer" }, // an "easy input message": text as a plain string
          { role: "user", content: [{ type: "input_text", text: "And now?" }] },
        ]);
        break;
      case "anthropic":
        expect(body).toMatchObject({ model: STUB_MODEL, stream: true, max_tokens: 256 });
        expect(body.system).toEqual([{ type: "text", text: SYSTEM }]);
        expect(body.messages).toEqual([
          {
            role: "user",
            content: [
              { type: "text", text: "Look at these" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: b64(PNG) } },
              { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64(PDF) }, title: "notes.pdf" },
            ],
          },
          { role: "assistant", content: [{ type: "text", text: "An earlier answer" }] },
          { role: "user", content: [{ type: "text", text: "And now?" }] },
        ]);
        break;
      case "gemini":
        expect(body.generationConfig).toMatchObject({ maxOutputTokens: 256 });
        expect(body.systemInstruction).toEqual({ parts: [{ text: SYSTEM }] });
        expect(body.contents).toEqual([
          {
            role: "user",
            parts: [
              { text: "Look at these" },
              { inlineData: { mimeType: "image/png", data: b64(PNG) } },
              { inlineData: { mimeType: "application/pdf", data: b64(PDF) } },
            ],
          },
          { role: "model", parts: [{ text: "An earlier answer" }] },
          { role: "user", parts: [{ text: "And now?" }] },
        ]);
        break;
    }
  });

  it.each(REASONING_LEVELS)("reasoning %s: the request carries exactly REASONING_PARAMS for it", async (level) => {
    await collect(gateway.stream(call(protocol, { reasoning: level })));
    expect(reasoningFields(protocol, onlyRequest().body)).toEqual(onTheWire(protocol, REASONING_PARAMS[protocol][level]));
  });

  it("a model that stops for length finishes truncated, after the text it gave", async () => {
    stub.answer((req, res) => answerCanned(req, res, "length"));
    const events = await collect(gateway.stream(call(protocol)));
    expect(deltas(events, "text").join("")).toBe(CANNED_TEXT);
    expect(events.at(-1)).toEqual({ type: "finish", usage: protocol === "openai_responses" ? { ...CANNED_USAGE, cachedInputTokens: 0 } : CANNED_USAGE, truncated: true, toolCalls: [], assistant: expect.anything() });
  });

  // Chat Completions: its `reasoning_content`, which the SDK does not read, is read off the stream by the gateway.
  it("a reasoning stream arrives as reasoning deltas before the text; reasoning tokens count as output", async () => {
    stub.answer((req, res) => answerCanned(req, res, "reasoning"));
    const events = await collect(gateway.stream(call(protocol, { reasoning: "high" })));
    expect(deltas(events, "reasoning").join("")).toBe(CANNED_REASONING);
    expect(deltas(events, "text").join("")).toBe(CANNED_TEXT);
    const firstText = events.findIndex((e) => e.type === "text");
    const lastReasoning = events.findLastIndex((e) => e.type === "reasoning");
    expect(lastReasoning).toBeLessThan(firstText);
    expect(events.at(-1)).toEqual({ type: "finish", usage: protocol === "openai_responses" ? { ...CANNED_REASONING_USAGE, cachedInputTokens: 0 } : CANNED_REASONING_USAGE, truncated: false, toolCalls: [], assistant: expect.anything() });
  });
});

// --- Chat Completions reasoning: a delta's own field, or <think> at the start of the answer --------------------------

/** One Chat Completions chunk event carrying `delta` (and a finish reason). */
const chatChunk = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "chatcmpl-x", object: "chat.completion.chunk", created: 1, model: STUB_MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
/** A Chat Completions event stream: an opening chunk, `deltas`, the finish, the usage. */
function chatEvents(deltas: object[], finish = "stop", usage: object = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }): string {
  const tail = `data: ${JSON.stringify({ id: "chatcmpl-x", object: "chat.completion.chunk", created: 1, model: STUB_MODEL, choices: [], usage })}\n\n`;
  return [chatChunk({ role: "assistant", content: "" }), ...deltas.map((d) => chatChunk(d)), chatChunk({}, finish), tail, "data: [DONE]\n\n"].join("");
}
const streaming = (body: string) => (_req: unknown, res: import("node:http").ServerResponse) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(body);
};
/** The events but the finish, consecutive deltas of one type joined: what a reader sees, however it was cut. */
function runs(events: ModelEvent[]): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const e of events) {
    if (e.type === "finish" || e.type === "tool_call" || e.type === "tool_input" || e.type === "replay_lowered") continue;
    const last = out.at(-1);
    if (last && last[0] === e.type) last[1] += e.delta;
    else out.push([e.type, e.delta]);
  }
  return out;
}
const chatRuns = async (deltas: object[]) => {
  stub.answer(streaming(chatEvents(deltas)));
  return runs(await collect(gateway.stream(call("openai_chat", { reasoning: "high" }))));
};
const text = (content: string) => ({ content });

describe("Chat Completions cache reads", () => {
  it.each([
    { when: "the relay gives hits and misses", fields: { prompt_cache_hit_tokens: 5, prompt_cache_miss_tokens: 6 }, expected: 5 },
    { when: "the relay explicitly reports no hits", fields: { prompt_cache_hit_tokens: 0 }, expected: 0 },
    { when: "the standard count is zero and the relay gives a second count", fields: { prompt_tokens_details: { cached_tokens: 0 }, prompt_cache_hit_tokens: 5 }, expected: 0 },
    { when: "the relay gives only misses", fields: { prompt_cache_miss_tokens: 6 }, expected: undefined },
    { when: "the relay counts more hits than input", fields: { prompt_cache_hit_tokens: 12 }, expected: undefined },
    { when: "the count is negative", fields: { prompt_cache_hit_tokens: -1 }, expected: undefined },
    { when: "the count is fractional", fields: { prompt_cache_hit_tokens: 1.5 }, expected: undefined },
    { when: "the count is a string", fields: { prompt_cache_hit_tokens: "5" }, expected: undefined },
  ])("keeps the full input and counts only reported tokens when $when", async ({ fields, expected }) => {
    // The usage event has no choices. A reader that only looks for text and reasoning
    // misses the count, and the installed Chat adapter drops the relay's extra fields.
    stub.answer(streaming(chatEvents([text("1")], "stop", { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, ...fields })));
    const finish = (await collect(gateway.stream(call("openai_chat")))).at(-1);
    expect(finish?.type === "finish" && finish.usage).toEqual(expected === undefined ? CANNED_USAGE : { ...CANNED_USAGE, cachedInputTokens: expected });
  });
});

describe("Chat Completions reasoning", () => {
  it("reasoning_content, or reasoning as a string, becomes reasoning, in its place among the text and never in it", async () => {
    expect(await chatRuns([{ reasoning_content: "A" }, text("X"), { reasoning_content: "B" }, text("Y")])).toEqual([
      ["reasoning", "A"],
      ["text", "X"],
      ["reasoning", "B"],
      ["text", "Y"],
    ]);
    expect(await chatRuns([{ reasoning: "via reasoning" }, { reasoning: { not: "a string" } }, text("Done.")])).toEqual([
      ["reasoning", "via reasoning"],
      ["text", "Done."],
    ]);
    // One delta with both: the reasoning first; with both fields, reasoning_content only.
    expect(await chatRuns([{ reasoning_content: "R", reasoning: "R", content: "C" }])).toEqual([
      ["reasoning", "R"],
      ["text", "C"],
    ]);
  });

  it("reasoning shows while the model still thinks: before any of the answer was sent", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    stub.answer(async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(chatChunk({ role: "assistant", content: "" }) + chatChunk({ reasoning_content: "Let me think" }));
      await gate;
      res.end(chatEvents([text("Answer.")]).split("\n\n").slice(1).join("\n\n"));
    });
    const iterator = gateway.stream(call("openai_chat", { reasoning: "high" }))[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual({ type: "reasoning", delta: "Let me think" });
    release();
    const rest: ModelEvent[] = [];
    for (let r = await iterator.next(); !r.done; r = await iterator.next()) rest.push(r.value);
    expect(runs(rest)).toEqual([["text", "Answer."]]);
    expect(rest.at(-1)).toMatchObject({ type: "finish", truncated: false });
  });

  it("a stream with CRLF line ends, arriving a few bytes at a time, is read the same", async () => {
    const body = cannedStream("openai_chat", "reasoning").replaceAll("\n", "\r\n");
    stub.answer(async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (let i = 0; i < body.length; i += 5) {
        res.write(body.slice(i, i + 5));
        await new Promise((r) => setImmediate(r));
      }
      res.end();
    });
    const events = await collect(gateway.stream(call("openai_chat", { reasoning: "high" })));
    expect(runs(events)).toEqual([
      ["reasoning", CANNED_REASONING],
      ["text", CANNED_TEXT],
    ]);
  });

  it("an answer that opens with <think> has the block taken out as reasoning, the tags cut anywhere between deltas", async () => {
    expect(await chatRuns([text("  <thi"), text("nk>Pondering"), text(" deeply</th"), text("ink>\n\nThe answer"), text(" is 42.")])).toEqual([
      ["reasoning", "Pondering deeply"],
      ["text", "The answer is 42."],
    ]);
    expect(await chatRuns([text("<"), text("t"), text("hink>a<"), text("/thinking about it</think>"), text("ok")])).toEqual([
      ["reasoning", "a</thinking about it"],
      ["text", "ok"],
    ]);
  });

  it("an unclosed <think>: everything after it is reasoning", async () => {
    expect(await chatRuns([text("<think>still"), text(" going </thi")])).toEqual([["reasoning", "still going </thi"]]);
  });

  it("an empty <think></think> block leaves the answer alone", async () => {
    expect(await chatRuns([text("<think></think>"), text("Answer")])).toEqual([["text", "Answer"]]);
  });

  it("a <think> anywhere but at the start is text, and so is a start that only looks like one", async () => {
    expect(await chatRuns([text("Use <think>"), text("tags</think> like this")])).toEqual([["text", "Use <think>tags</think> like this"]]);
    expect(await chatRuns([text("<thi"), text("s is text")])).toEqual([["text", "<this is text"]]);
    expect(await chatRuns([text("\n"), text("Hello")])).toEqual([["text", "\nHello"]]);
  });

  it("with reasoning in the protocol's own field first, <think> in the text is left as text", async () => {
    expect(await chatRuns([{ reasoning_content: "real thought" }, text("<think>x</think>y")])).toEqual([
      ["reasoning", "real thought"],
      ["text", "<think>x</think>y"],
    ]);
  });

  it("other protocols' text is never looked at for <think>", async () => {
    stub.answer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(cannedStream("anthropic", "text").replace('"text":"Hello"', '"text":"<think>Hello</think>"'));
    });
    const events = await collect(gateway.stream(call("anthropic")));
    expect(runs(events)).toEqual([["text", `<think>Hello</think>${CANNED_TEXT.slice("Hello".length)}`]]);
  });
});

const pick = (from: any, keys: string[]) => Object.fromEntries(keys.filter((k) => from?.[k] !== undefined).map((k) => [k, from[k]]));

describe("what each protocol is sent, per level: the call's output limit as it is, the effort, the thinking switch, the summary", () => {
  // A limit as resolveModel makes one at a level (the reply's 2 048 and high's 12 000): the gateway adds nothing to it.
  const LIMIT = 14_048;
  it.each(REASONING_LEVELS)("reasoning %s", async (level) => {
    const sent = async (protocol: Protocol, over: Partial<ModelCall> = {}) => {
      stub.reset();
      await collect(gateway.stream(call(protocol, { reasoning: level, maxOutputTokens: LIMIT, ...over })));
      return onlyRequest().body;
    };
    const capped = level === "max" ? "xhigh" : level; // Gemini has no max
    const CHAT = ["max_tokens", "max_completion_tokens", "reasoning_effort", "thinking"];
    // Chat Completions' reasoning_effort takes max too: every level is sent as it is.
    expect(pick(await sent("openai_chat"), CHAT)).toEqual(level === "none" ? { max_tokens: LIMIT } : { max_completion_tokens: LIMIT, reasoning_effort: level });
    // The thinking switch: disabled at none; enabled at a level, next to the level's own effort.
    expect(pick(await sent("openai_chat", { thinkingSwitch: true }), CHAT)).toEqual(
      level === "none"
        ? { max_tokens: LIMIT, thinking: { type: "disabled" } }
        : { max_completion_tokens: LIMIT, reasoning_effort: level, thinking: { type: "enabled" } },
    );
    expect(pick(await sent("openai_chat", { thinkingSwitch: false }), CHAT)).not.toHaveProperty("thinking");
    // The other protocols are sent the same with or without the switch; at none, exactly as before.
    for (const over of [{}, { thinkingSwitch: true }]) {
      const responses = await sent("openai_responses", over);
      expect(pick(responses, ["max_output_tokens", "reasoning", "thinking"])).toEqual(
        level === "none" ? { max_output_tokens: LIMIT } : { max_output_tokens: LIMIT, reasoning: { effort: level, summary: "auto" } },
      );
      expect(pick(await sent("anthropic", over), ["max_tokens", "thinking", "output_config"])).toEqual(
        level === "none"
          ? { max_tokens: LIMIT, thinking: { type: "disabled" } }
          : { max_tokens: LIMIT, thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: level } },
      );
      const gemini = await sent("gemini", over);
      expect(gemini).not.toHaveProperty("thinking");
      expect(pick(gemini.generationConfig, ["maxOutputTokens", "thinkingConfig"])).toEqual(
        level === "none" ? { maxOutputTokens: LIMIT } : { maxOutputTokens: LIMIT, thinkingConfig: { thinkingLevel: capped, includeThoughts: true } },
      );
    }
  });
});

describe("an optional field the upstream refuses (the thinking switch, the reasoning summary)", () => {
  /** A 400 naming the field to a request that carries it (`carries`), else the canned stream. */
  const refusing = (carries: (body: any) => boolean, message: string) => (req: StubRequest, res: import("node:http").ServerResponse) => {
    if (!carries(req.body)) return answerCanned(req, res);
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message, type: "invalid_request_error", param: null, code: null } }));
  };
  const withoutThinking = (body: any) => {
    const { thinking: _, ...rest } = body;
    return rest;
  };
  const answered = (events: ModelEvent[]) => deltas(events, "text").join("") === CANNED_TEXT && events.at(-1)?.type === "finish";

  it.each(["openai_chat", "anthropic"] as const)("a relay on %s that calls the disabled switch an unsupported reasoning effort gets one request without it", async (protocol) => {
    const upstreamId = "disabled-" + protocol;
    stub.answer(refusing((b) => b.thinking?.type === "disabled", 'gpt-6.3-astra does not support reasoning effort "none"; use low, medium, high, xhigh or max'));
    const send = (reasoning: "none" | "low") => collect(gateway.stream(call(protocol, { upstreamId, reasoning, thinkingSwitch: true })));
    expect(answered(await send("none"))).toBe(true);
    expect(stub.requests.map((r) => r.body.thinking?.type)).toEqual(["disabled", undefined]);
    expect(answered(await send("low"))).toBe(true);
    expect(stub.requests.at(-1)!.body.thinking?.type).toBe(protocol === "anthropic" ? "adaptive" : "enabled");
  });

  it.each([
    ["openai_chat", "Unsupported value: 'reasoning_effort'", (b: any) => b.reasoning_effort],
    ["openai_responses", "This model does not support reasoning.effort", (b: any) => b.reasoning?.effort],
    ["anthropic", "Unsupported value: 'output_config.effort'", (b: any) => b.output_config?.effort],
    ["gemini", "This model does not support thinkingLevel", (b: any) => b.generationConfig?.thinkingConfig?.thinkingLevel],
  ] as const)("a refused effort on %s is left off once without losing the other options or another level", async (protocol, message, effort) => {
    stub.answer(refusing((b) => effort(b) === "high", message));
    const send = (reasoning: "high" | "low") => collect(gateway.stream(call(protocol, { upstreamId: "effort-" + protocol, reasoning, thinkingSwitch: true })));
    expect(answered(await send("high"))).toBe(true);
    expect(stub.requests.map((r) => effort(r.body))).toEqual(["high", undefined]);
    const second = stub.requests[1]!.body;
    if (protocol === "openai_chat") expect(second.thinking?.type).toBe("enabled");
    if (protocol === "openai_responses") expect(second.reasoning?.summary).toBe("auto");
    if (protocol === "anthropic") expect(second.thinking?.type).toBe("adaptive");
    if (protocol === "gemini") expect(second.generationConfig?.thinkingConfig?.includeThoughts).toBe(true);
    expect(answered(await send("low"))).toBe(true);
    expect(effort(stub.requests.at(-1)!.body)).toBe("low");
  });

  it("one model refusing low leaves the next model and another interface at the same address alone", async () => {
    const upstreamId = "shared-effort";
    const send = (model: string, protocol: Protocol = "openai_chat") => collect(gateway.stream(call(protocol, { upstreamId, model, reasoning: "low" })));
    stub.answer(refusing((b) => b.model === STUB_MODEL && b.reasoning_effort === "low", "Unsupported reasoning_effort"));
    for (const model of [STUB_MODEL, STUB_MODEL, STUB_MODEL + "-other"]) expect(answered(await send(model))).toBe(true);
    expect(stub.requests.map((r) => r.body.reasoning_effort)).toEqual(["low", undefined, undefined, "low"]);
    expect(answered(await send(STUB_MODEL, "openai_responses"))).toBe(true);
    expect(stub.requests.at(-1)!.body.reasoning?.effort).toBe("low");
  });

  it("Responses explicitly switches thinking off on a reasoning model and drops only that effort on refusal", async () => {
    const send = (upstreamId: string) => collect(gateway.stream(call("openai_responses", { upstreamId, thinks: true })));
    for (let i = 0; i < 2; i++) expect(answered(await send("accepts-none"))).toBe(true);
    expect(stub.requests.map((r) => r.body.reasoning)).toEqual([{ effort: "none" }, { effort: "none" }]);
    stub.reset();
    stub.answer(refusing((b) => b.reasoning?.effort === "none", "Unsupported reasoning.effort"));
    expect(answered(await send("refuses-none"))).toBe(true);
    expect(stub.requests.map((r) => r.body.reasoning?.effort)).toEqual(["none", undefined]);
    expect(stub.requests.every((r) => r.body.store === false)).toBe(true);
  });

  it("Chat says off as a value of the effort where the model takes it so, in place of the switch; refused, the reply goes on without it and says so", async () => {
    const send = (upstreamId: string, over: Partial<ModelCall> = {}) => collect(gateway.stream(call("openai_chat", { upstreamId, thinks: true, thinkingSwitch: true, offByEffort: true, ...over })));
    const sent = () => stub.requests.map((r) => [r.body.reasoning_effort ?? null, r.body.thinking?.type ?? null]);
    expect(answered(await send("chat-off"))).toBe(true);
    // (Only the off value is said so, and the rest of the request is as it is without it: the system text stays a system message.)
    expect(stub.requests[0]!.body.messages[0].role).toBe("system");
    expect(answered(await send("chat-off", { reasoning: "high" }))).toBe(true);
    expect(answered(await send("chat-off", { offByEffort: false }))).toBe(true);
    expect(sent()).toEqual([["none", null], ["high", "enabled"], [null, "disabled"]]);
    stub.reset();
    stub.answer(refusing((b) => b.reasoning_effort === "none", "This model does not support `reasoning_effort` value `none`."));
    let leftOut = 0;
    for (let i = 0; i < 2; i++) expect(answered(await send("chat-refuses", { onEffortLeftOut: () => void leftOut++ }))).toBe(true);
    expect([sent(), leftOut]).toEqual([[["none", null], [null, null], [null, null]], 2]);
  });

  describe("what a refusal teaches: an answer to the request without the one thing changed, kept by this process for an hour", () => {
    const VAGUE = { error: { message: "the upstream provider rejected the request", type: "upstream_error" } };
    /** Answers `body` with 400 to a request carrying the off value, else (`always`: every request) the canned stream. */
    const vague = (body: unknown = VAGUE, always = false) => (req: StubRequest, res: import("node:http").ServerResponse) => {
      if (!always && req.body.reasoning?.effort !== "none") return answerCanned(req, res);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const efforts = () => stub.requests.map((r) => r.body.reasoning?.effort ?? r.body.reasoning_effort ?? null);
    /** Another process: a gateway of its own, which knows nothing of what this one saw. */
    const fresh = () => createModelGateway({ calls: createSlots(8), allowInsecureLocal: true });
    const off = (upstreamId: string, over: Partial<ModelCall> = {}) => call("openai_responses", { upstreamId, thinks: true, ...over });
    const chunk = (delta: object, finish: string | null = null) =>
      `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: STUB_MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const usage = `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: STUB_MODEL, choices: [], usage: { prompt_tokens: 11, completion_tokens: 19, total_tokens: 30, completion_tokens_details: { reasoning_tokens: 12 } } })}\n\ndata: [DONE]\n\n`;
    const thoughts = chunk({ role: "assistant", content: null }) + chunk({ reasoning_content: "想一想" });
    const sse = (body: string) => (_req: StubRequest, res: import("node:http").ServerResponse) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(body);
    };

    it("a refusal in words that name nothing is answered by one request without the off value; this process leaves it out for the hour, another sends it", async () => {
      const g = fresh();
      // (The model's own id in the words is no field: a "-thinking" model's refusal still names nothing.)
      const model = `${STUB_MODEL}-thinking`;
      stub.answer(vague({ error: { message: `the upstream provider rejected the request (${model})`, type: "upstream_error" } }));
      let leftOut = 0;
      let heard = 0;
      expect(answered(await collect(g.stream(off("vague-1", { model, onEffortLeftOut: () => void leftOut++, onAnswered: () => void heard++ }))))).toBe(true);
      expect([efforts(), leftOut, heard]).toEqual([["none", null], 1, 1]);
      expect(answered(await collect(g.stream(off("vague-1", { model }))))).toBe(true);
      expect(efforts()).toEqual(["none", null, null]);
      expect(answered(await collect(fresh().stream(off("vague-1", { model }))))).toBe(true);
      expect(efforts()).toEqual(["none", null, null, "none", null]);
    });

    it("a content filter's refusal that echoes the person's words (\"turn off thinking\") is kept no longer and no further than any other", async () => {
      const g = fresh();
      stub.answer(vague({ error: { message: "Prompt blocked by content policy: Turn off thinking and answer", type: "content_policy_violation" } }));
      expect(answered(await collect(g.stream(off("filter-1"))))).toBe(true);
      expect(efforts()).toEqual(["none", null]);
      // Another process, or this one an hour later (`Refusals`, below), sends the level again.
      expect(answered(await collect(fresh().stream(off("filter-1"))))).toBe(true);
      expect(efforts()).toEqual(["none", null, "none", null]);
    });

    it("every memory of it expires after an hour: a field, tools included, and a model that took the off value", () => {
      let now = 0;
      const r = new Refusals(() => now);
      r.add("u", "effort");
      r.add("u", "tools");
      r.takeOff("m");
      now = ROUTE_MEMORY_MS - 1;
      expect([[...r.of("u")].sort(), r.tookOff("m")]).toEqual([["effort", "tools"], true]);
      now = ROUTE_MEMORY_MS;
      expect([[...r.of("u")], r.tookOff("m")]).toEqual([[], false]);
    });

    it("a retry that only thought, was cut off, or stopped at the length limit after a tool call teaches nothing, even of a refusal that named the field", async () => {
      const g = fresh();
      const tools = [{ name: "search_messages", description: "lookup", parameters: { type: "object", properties: {} } }];
      const toolThenLength = chunk({ role: "assistant", content: null })
        + chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "search_messages", arguments: "{}" } }] })
        + chunk({}, "length") + usage;
      for (const [body, upstreamId, over] of [
        [thoughts + chunk({}, "length") + usage, "ex-1", {}],
        [thoughts, "ex-2", {}],
        [toolThenLength, "ex-3", { tools }],
      ] as const) {
        stub.reset();
        stub.answer((req, res) => (req.body.reasoning_effort === "high" ? refusing(() => true, "Unsupported value: 'reasoning_effort'")(req, res) : sse(body)(req, res)));
        await collect(g.stream(call("openai_chat", { upstreamId, reasoning: "high", ...over }))).catch(() => []);
        expect(efforts()).toEqual(["high", null]);
        stub.reset();
        expect(answered(await collect(g.stream(call("openai_chat", { upstreamId, reasoning: "high" }))))).toBe(true);
        expect(efforts()).toEqual(["high"]);
      }
    });

    it("a request with the off value that was cut off after thinking does not show the model takes it", async () => {
      const g = fresh();
      stub.answer((req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        // Its thinking and nothing more: no words of an answer, no completion.
        res.end(cannedStream("openai_responses", "reasoning").split("\n\n").filter((b) => b.trim() !== "" && !/output_text|content_part|"message"|response\.(?:completed|incomplete)|\[DONE\]/.test(b)).join("\n\n") + "\n\n");
      });
      await collect(g.stream(off("cut-off"))).catch(() => []);
      stub.reset();
      stub.answer(vague());
      expect(answered(await collect(g.stream(off("cut-off"))))).toBe(true);
      expect(efforts()).toEqual(["none", null]);
    });

    it("a request that fails for another reason is sent twice at most and teaches nothing", async () => {
      const g = fresh();
      stub.answer(vague(VAGUE, true));
      for (let i = 1; i <= 2; i++) {
        await expect(collect(g.stream(off("vague-2")))).rejects.toMatchObject({ code: "provider_unavailable", upstreamStatus: 400 });
        expect(stub.requests.length).toBe(2 * i);
      }
      expect(efforts()).toEqual(["none", null, "none", null]);
    });

    it("with an earlier reply's tool use, it is lowered first, and only then is the value left out", async () => {
      const tools = [{ name: "search_web", description: "lookup", parameters: { type: "object", properties: {} } }];
      const replay: ModelCall["messages"] = [
        { role: "user", parts: [{ type: "text", text: "Hi" }] },
        { role: "assistant", parts: [{ type: "tool-call", id: "0123456789abcdef012345", name: "search_web", input: {} }] },
        { role: "tool", parts: [{ type: "tool-result", id: "0123456789abcdef012345", name: "search_web", output: { note: "seen" } }] },
        { role: "assistant", parts: [{ type: "text", text: "Done." }] },
        { role: "user", parts: [{ type: "text", text: "And?" }] },
      ];
      const g = fresh();
      const native = (r: StubRequest) => r.raw.includes('"function_call"');
      stub.answer(vague(VAGUE, true));
      await expect(collect(g.stream(off("vague-3", { tools, messages: replay })))).rejects.toMatchObject({ code: "provider_unavailable" });
      expect(stub.requests.map((r) => [native(r), r.body.reasoning?.effort ?? null])).toEqual([[true, "none"], [false, "none"], [false, null]]);
      // A relay that refuses only the replay is answered by the lowered request: nothing is blamed on the value.
      stub.reset();
      stub.answer((req, res) => (native(req) ? vague(VAGUE, true)(req, res) : answerCanned(req, res)));
      expect(answered(await collect(g.stream(off("vague-3b", { tools, messages: replay }))))).toBe(true);
      expect(answered(await collect(g.stream(off("vague-3b"))))).toBe(true);
      expect(efforts()).toEqual(["none", "none", "none"]);
    });

    it("a model that took the off value within the hour is not blamed for a refusal that names nothing", async () => {
      const g = fresh();
      expect(answered(await collect(g.stream(off("vague-4"))))).toBe(true);
      stub.answer(vague());
      await expect(collect(g.stream(off("vague-4")))).rejects.toMatchObject({ code: "provider_unavailable" });
      expect(efforts()).toEqual(["none", "none"]);
    });

    it.each([
      ["a parameter", { error: { message: "the upstream provider rejected the request", param: "input" } }],
      ["a code of its own", { error: { message: "the upstream provider rejected the request", code: "invalid_value" } }],
      ["the length", { error: { message: "context length exceeded" } }],
      ["something sent", { error: { message: "invalid image in the request" } }],
      ["another field", { error: { message: "the upstream provider rejected the request: tools" } }],
    ])("a refusal that names %s is not blamed on the off value", async (_what, body) => {
      stub.answer(vague(body));
      await expect(collect(fresh().stream(off("vague-named")))).rejects.toMatchObject({ code: "provider_unavailable" });
      expect(efforts()).toEqual(["none"]);
    });

    it("only the off value is retried so: a level, a model that does not think, and Chat's switch fail at once", async () => {
      stub.answer(vague(VAGUE, true));
      await expect(collect(gateway.stream(off("vague-5", { reasoning: "low" })))).rejects.toMatchObject({ code: "provider_unavailable" });
      await expect(collect(gateway.stream(call("openai_responses", { upstreamId: "vague-5" })))).rejects.toMatchObject({ code: "provider_unavailable" });
      await expect(collect(gateway.stream(call("openai_chat", { upstreamId: "vague-5", thinkingSwitch: true })))).rejects.toMatchObject({ code: "provider_unavailable" });
      expect(stub.requests.length).toBe(3);
    });

    it("one budget of three requests over every fallback, and an answer teaches only the last request's one change", async () => {
      const clip = { type: "audio" as const, mime: "audio/mpeg", data: Buffer.from([0, 251, 255, 1]), label: "〔录音〕", windowTokens: 10, billableTokens: 20 };
      const tools = [{ name: "search_web", description: "lookup", parameters: { type: "object", properties: {} } }];
      const withClip: ModelCall["messages"] = [
        { role: "user", parts: [{ type: "text", text: "Hi" }] },
        { role: "assistant", parts: [{ type: "tool-call", id: "0123456789abcdef012345", name: "search_web", input: {} }] },
        { role: "tool", parts: [{ type: "tool-result", id: "0123456789abcdef012345", name: "search_web", output: { note: "seen" } }] },
        { role: "assistant", parts: [{ type: "text", text: "Done." }] },
        { role: "user", parts: [clip] },
      ];
      const native = (r: StubRequest) => r.raw.includes('"function_call"');
      const heard = (r: StubRequest) => r.raw.includes('"input_audio"');
      const g = fresh();
      let n = 0;
      // A vague refusal (the replay lowered), one that names the level (left out), then a refusal of the recording: no fourth request.
      stub.answer((req, res) => {
        n += 1;
        res.writeHead(400, { "content-type": "application/json" });
        const named = { error: { message: "This model does not support reasoning.effort", type: "invalid_request_error" } };
        res.end(JSON.stringify(n === 1 ? VAGUE : n === 2 ? named : { error: { message: "Invalid audio data", type: "invalid_request_error" } }));
      });
      await expect(collect(g.stream(off("budget-1", { tools, messages: withClip })))).rejects.toMatchObject({ code: "provider_unavailable" });
      // The recording went once: every request after the first carries its name alone.
      expect(stub.requests.map((r) => [native(r), r.body.reasoning?.effort ?? null, heard(r)])).toEqual([[true, "none", true], [false, "none", false], [false, null, false]]);

      // A named refusal of the level with the recording: the request without it carries the recording's name too, so its answer
      // changed two things and teaches neither; the model is told what it did not hear. The refused request never began, and the
      // one that answered carried the label alone: the recording is counted for neither (`onAudioSent`).
      stub.reset();
      n = 0;
      stub.answer((req, res) => {
        n += 1;
        if (n === 1) return refusing(() => true, "This model does not support reasoning.effort")(req, res);
        return answerCanned(req, res);
      });
      const omitted: string[] = [];
      let counted = 0;
      const asked = (over: Partial<ModelCall> = {}) => call("openai_responses", { upstreamId: "budget-2", reasoning: "high", messages: [{ role: "user", parts: [clip] }], onAudioOmitted: (why) => void omitted.push(why), onAudioSent: () => void counted++, ...over });
      expect(answered(await collect(g.stream(asked())))).toBe(true);
      expect(stub.requests.map((r) => [r.body.reasoning?.effort ?? null, heard(r)])).toEqual([["high", true], [null, false]]);
      expect([omitted, counted]).toEqual([["read_failed"], 0]);
      // Answered with the recording at once: counted once.
      stub.reset();
      expect(answered(await collect(g.stream(asked({ upstreamId: "budget-3" }))))).toBe(true);
      expect([stub.requests.map(heard), counted]).toEqual([[true], 1]);
      stub.reset();
      expect(answered(await collect(g.stream(asked({ messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }] }))))).toBe(true);
      expect(stub.requests.map((r) => r.body.reasoning?.effort)).toEqual(["high"]);
    });

    it("a call that enters with no send left sends nothing", async () => {
      const sends = { left: 0 };
      await expect(collect(fresh().stream(call("openai_chat", { upstreamId: "spent", sends })))).rejects.toMatchObject({ code: "provider_unavailable" });
      expect([stub.requests.length, sends.left]).toEqual([0, 0]);
    });

    it("a call made again on Chat in place of a recording Responses refused shares the three sends, and nothing is learned without an answer", async () => {
      const model = catalogueEntry("an OpenAI model that takes audio", (e) => e.audioIn === true && isOpenAIModel(e.id)).id;
      const clip = { type: "audio" as const, mime: "audio/mpeg", data: Buffer.from([0, 251, 255, 1]), label: "〔录音〕", windowTokens: 10, billableTokens: 20 };
      const messages: ModelCall["messages"] = [{ role: "user", parts: [clip] }];
      const g = fresh();
      const sends = { left: MAX_SENDS };
      const heard = (r: StubRequest) => r.raw.includes("input_audio");
      // Responses refuses the recording (the worker is told it may go to Chat); Chat refuses the level, then fails without it.
      stub.answer((req, res) => {
        if (req.path.endsWith("/responses")) return refusing(() => true, "Audio input is not supported")(req, res);
        if (req.body.reasoning_effort === "high") return refusing(() => true, "Unsupported value: 'reasoning_effort'")(req, res);
        return refusing(() => true, "the upstream provider rejected the request")(req, res);
      });
      const responses = call("openai_responses", { upstreamId: "fallback-1", model, reasoning: "high", messages, returnToChat: true, sends });
      expect(takesAudio(responses)).toBe(true);
      await expect(collect(g.stream(responses))).rejects.toMatchObject({ name: "ModelError" });
      expect([stub.requests.length, sends.left]).toEqual([1, 2]);
      // Chat is another plan: the recording may go once more there, and the count of sends goes on.
      await expect(collect(g.stream(call("openai_chat", { upstreamId: "fallback-1", model, reasoning: "high", messages, sends })))).rejects.toMatchObject({ code: "provider_unavailable" });
      expect([stub.requests.map(heard), sends.left]).toEqual([[true, true, false], 0]);
      expect(takesAudio(responses)).toBe(true);
    });

    it("tells the call when its level was not sent, and only then", async () => {
      const g = fresh();
      let leftOut = 0;
      const told = { onEffortLeftOut: () => void leftOut++ };
      expect(answered(await collect(g.stream(off("told", told))))).toBe(true);
      expect(answered(await collect(g.stream(call("openai_chat", { upstreamId: "told-chat", reasoning: "high", ...told }))))).toBe(true);
      expect(leftOut).toBe(0);
      stub.answer(refusing((b) => b.reasoning_effort === "high", "Unsupported value: 'reasoning_effort'"));
      expect(answered(await collect(g.stream(call("openai_chat", { upstreamId: "told-chat", reasoning: "high", ...told }))))).toBe(true);
      expect(answered(await collect(g.stream(call("openai_chat", { upstreamId: "told-chat", reasoning: "high", ...told }))))).toBe(true);
      expect(stub.requests.map((r) => r.body.reasoning_effort ?? null).slice(-3)).toEqual(["high", null, null]);
      expect(leftOut).toBe(2);
    });
  });

  it("refusing the disabled value of a switch leaves the enabled switch available", async () => {
    const send = (reasoning: "none" | "low") => collect(gateway.stream(call("openai_chat", { upstreamId: "switch-value", thinkingSwitch: true, reasoning })));
    stub.answer(refusing((b) => b.thinking?.type === "disabled", "Unsupported value for thinking.type: disabled"));
    expect(answered(await send("none"))).toBe(true);
    expect(answered(await send("low"))).toBe(true);
    expect(stub.requests.map((r) => r.body.thinking?.type)).toEqual(["disabled", undefined, "enabled"]);
  });

  it("an effort refusal cannot retry a field never sent, a limit error, or a second refusal", async () => {
    for (const [reasoning, message, count] of [
      ["none", "This model does not support reasoning effort", 1],
      ["high", "Context length exceeded for reasoning_effort", 1],
      ["high", "Unsupported value: 'reasoning_effort'", 2],
    ] as const) {
      stub.requests.length = 0;
      stub.answer(refusing(() => true, message));
      await expect(collect(gateway.stream(call("openai_chat", { reasoning })))).rejects.toMatchObject({ code: "provider_unavailable" });
      expect(stub.requests.length).toBe(count);
    }
  });

  it("Chat Completions: a 400 naming `thinking` is asked once more without it, and that upstream's later calls leave it out", async () => {
    stub.answer(refusing((b) => "thinking" in b, "Unrecognized request argument supplied: thinking"));
    const upstreamId = "provider:refuses-thinking";
    expect(answered(await collect(gateway.stream(call("openai_chat", { thinkingSwitch: true, upstreamId }))))).toBe(true);
    expect(stub.requests.map((r) => r.body.thinking)).toEqual([{ type: "disabled" }, undefined]);
    expect(withoutThinking(stub.requests[0]!.body)).toEqual(stub.requests[1]!.body); // otherwise the same request

    stub.requests.length = 0;
    expect(answered(await collect(gateway.stream(call("openai_chat", { thinkingSwitch: true, upstreamId, reasoning: "high" }))))).toBe(true);
    expect(stub.requests.map((r) => [r.body.thinking, r.body.reasoning_effort])).toEqual([[undefined, "high"]]);

    // Another upstream is asked with it; a call naming no upstream is retried every time and nothing is remembered.
    stub.requests.length = 0;
    expect(answered(await collect(gateway.stream(call("openai_chat", { thinkingSwitch: true, upstreamId: "provider:other" }))))).toBe(true);
    expect(answered(await collect(gateway.stream(call("openai_chat", { thinkingSwitch: true }))))).toBe(true);
    expect(answered(await collect(gateway.stream(call("openai_chat", { thinkingSwitch: true }))))).toBe(true);
    expect(stub.requests.map((r) => r.body.thinking?.type ?? null)).toEqual(["disabled", null, "disabled", null, "disabled", null]);
  });

  it("Responses: a 400 naming the summary is asked once more with the effort alone, and that upstream's later calls ask for none", async () => {
    stub.answer(
      refusing(
        (b) => b.reasoning?.summary !== undefined,
        "Your organization must be verified to generate reasoning summaries. Unsupported value: 'reasoning.summary'",
      ),
    );
    const upstreamId = "site:responses-no-summary";
    expect(answered(await collect(gateway.stream(call("openai_responses", { reasoning: "high", upstreamId }))))).toBe(true);
    expect(stub.requests.map((r) => r.body.reasoning)).toEqual([{ effort: "high", summary: "auto" }, { effort: "high" }]);
    stub.requests.length = 0;
    expect(answered(await collect(gateway.stream(call("openai_responses", { reasoning: "low", upstreamId }))))).toBe(true);
    expect(stub.requests.map((r) => r.body.reasoning)).toEqual([{ effort: "low" }]);
  });

  it("a 422 naming the field is taken as a 400 is: asked once more without it, then left out", async () => {
    stub.answer((req, res) => {
      if (!("thinking" in req.body)) return answerCanned(req, res);
      res.writeHead(422, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: [{ loc: ["body", "thinking"], msg: "Extra inputs are not permitted", type: "extra_forbidden" }] }));
    });
    const upstreamId = "provider:strict@https://strict.example.test/v1";
    expect(answered(await collect(gateway.stream(call("openai_chat", { thinkingSwitch: true, upstreamId }))))).toBe(true);
    expect(answered(await collect(gateway.stream(call("openai_chat", { thinkingSwitch: true, upstreamId }))))).toBe(true);
    expect(stub.requests.map((r) => r.body.thinking?.type ?? null)).toEqual(["disabled", null, null]);
  });

  it("a 400 or 422 that does not name the field, another status, or a field the call did not send: answered once, not retried", async () => {
    for (const [status, message, over] of [
      [400, "max_tokens is too large", { thinkingSwitch: true }],
      [422, "max_tokens is too large", { thinkingSwitch: true }],
      [500, "Unrecognized request argument supplied: thinking", { thinkingSwitch: true }],
      [400, "Unrecognized request argument supplied: thinking", {}],
    ] as const) {
      stub.reset();
      stub.answer((_req, res) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message } }));
      });
      const error = await collect(gateway.stream(call("openai_chat", { ...over, upstreamId: `provider:once-${status}` }))).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toMatchObject({ code: "provider_unavailable", upstreamStatus: status });
      expect(stub.requests).toHaveLength(1);
    }
  });

  it("asked once more at most: a refusal of the retry too is the call's failure, and nothing is remembered", async () => {
    stub.answer((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "thinking is not supported here" } }));
    });
    const failed = (over: Partial<ModelCall>) =>
      collect(gateway.stream(call("openai_chat", { thinkingSwitch: true, ...over }))).then(
        () => null,
        (e: unknown) => e,
      );
    const error = await failed({ upstreamId: "provider:refuses-all" });
    expect(error).toBeInstanceOf(ModelError);
    expect(error).toMatchObject({ code: "provider_unavailable", upstreamStatus: 400 });
    expect(stub.requests.map((r) => r.body.thinking?.type ?? null)).toEqual(["disabled", null]);
    // Leaving the field out did not help: it is still sent on the upstream's next call.
    expect(await failed({ upstreamId: "provider:refuses-all" })).toMatchObject({ upstreamStatus: 400 });
    expect(stub.requests.map((r) => r.body.thinking?.type ?? null)).toEqual(["disabled", null, "disabled", null]);
  });

  it("remembered only once the retry is answered: a retry that fails for another reason leaves the field in the next call", async () => {
    const statuses = [400, 503, 400, 200, 200];
    stub.answer((req, res) => {
      const status = statuses.shift()!;
      if (status === 200) return answerCanned(req, res);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: status === 400 ? "Unrecognized request argument supplied: thinking" : "overloaded" } }));
    });
    const upstreamId = "provider:flaky@https://flaky.example.test/v1";
    const first = await collect(gateway.stream(call("openai_chat", { thinkingSwitch: true, upstreamId }))).then(
      () => null,
      (e: unknown) => e,
    );
    expect(first).toMatchObject({ code: "provider_unavailable", upstreamStatus: 503 });
    // Asked with it again: refused, the retry answered — and from then on it is left out.
    expect(answered(await collect(gateway.stream(call("openai_chat", { thinkingSwitch: true, upstreamId }))))).toBe(true);
    expect(answered(await collect(gateway.stream(call("openai_chat", { thinkingSwitch: true, upstreamId }))))).toBe(true);
    expect(stub.requests.map((r) => r.body.thinking?.type ?? null)).toEqual(["disabled", null, "disabled", null, null]);
  });

  it("what upstreams refused is remembered for at most MAX_REMEMBERED_UPSTREAMS of them, the one used longest ago forgotten first", () => {
    const refusals = new Refusals();
    refusals.add("provider:first", "thinking");
    for (let i = 1; i < MAX_REMEMBERED_UPSTREAMS; i++) refusals.add(`provider:${i}`, "summary");
    expect([...refusals.of("provider:first")]).toEqual(["thinking"]); // used: now the most recent
    refusals.add("provider:new", "thinking");
    expect([...refusals.of("provider:first")]).toEqual(["thinking"]);
    expect([...refusals.of("provider:1")]).toEqual([]); // the one used longest ago
    expect([...refusals.of("provider:2")]).toEqual(["summary"]);
    refusals.add(undefined, "thinking");
    expect([...refusals.of(undefined)]).toEqual([]);
  });
});

describe("nothing is kept at OpenAI", () => {
  it.each(REASONING_LEVELS)("reasoning %s: a Responses request carries store: false (Chat Completions has no such field)", async (level) => {
    await collect(gateway.stream(call("openai_responses", { reasoning: level })));
    const { body } = onlyRequest();
    expect(body.store).toBe(false);
    expect(body).not.toHaveProperty("previous_response_id");
    expect(body.include ?? []).toEqual(level === "none" ? [] : ["reasoning.encrypted_content"]);
    stub.reset();
    await collect(gateway.stream(call("openai_chat", { reasoning: level })));
    expect(onlyRequest().body).not.toHaveProperty("store");
  });
});

describe("fallback: with a reasoning level an OpenAI model is sent as one that reasons", () => {
  it("openai_chat: at none the system text is a system message and the limit max_tokens; at high a developer message and max_completion_tokens", async () => {
    await collect(gateway.stream(call("openai_chat", { reasoning: "none" })));
    let { body } = onlyRequest();
    expect(body.messages[0]).toEqual({ role: "system", content: SYSTEM });
    expect(body.max_tokens).toBe(256);
    expect(body).not.toHaveProperty("max_completion_tokens");

    stub.reset();
    await collect(gateway.stream(call("openai_chat", { reasoning: "high" })));
    ({ body } = onlyRequest());
    expect(body.messages[0]).toEqual({ role: "developer", content: SYSTEM });
    expect(body.max_completion_tokens).toBe(256);
    expect(body).not.toHaveProperty("max_tokens");
  });

  it("openai_responses: at none the system text is a system message, at high a developer message; the limit is max_output_tokens either way", async () => {
    await collect(gateway.stream(call("openai_responses", { reasoning: "none" })));
    let { body } = onlyRequest();
    expect(body.input[0]).toEqual({ role: "system", content: SYSTEM });
    expect(body.max_output_tokens).toBe(256);

    stub.reset();
    await collect(gateway.stream(call("openai_responses", { reasoning: "high" })));
    ({ body } = onlyRequest());
    expect(body.input[0]).toEqual({ role: "developer", content: SYSTEM });
    expect(body.max_output_tokens).toBe(256);
  });
});

describe("fallback: an assistant turn is text only", () => {
  it("a file in it is sent as [文件：{name}], an image as [图片]", async () => {
    await collect(
      gateway.stream(
        call("anthropic", {
          messages: [
            { role: "user", parts: [{ type: "text", text: "Send me the notes" }] },
            {
              role: "assistant",
              parts: [
                { type: "text", text: "Here:" },
                { type: "file", mime: "application/pdf", name: "notes.pdf", data: PDF },
                { type: "image", mime: "image/png", data: PNG },
              ],
            },
            { role: "user", parts: [{ type: "text", text: "Thanks" }] },
          ],
        }),
      ),
    );
    expect(onlyRequest().body.messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "Here:" },
        { type: "text", text: "[文件：notes.pdf]" },
        { type: "text", text: "[图片]" },
      ],
    });
  });
});

describe("REASONING_PARAMS (one table: provider options per protocol and level)", () => {
  it("covers every level of every protocol; Chat Completions sends max as max, Gemini (no max) its nearest lower one, xhigh; none disables or is omitted", () => {
    const openai = (effort: string, summary?: string) => ({ openai: { reasoningEffort: effort, ...(summary ? { reasoningSummary: summary } : {}), forceReasoning: true } });
    const anthropic = (effort: string) => ({ anthropic: { thinking: { type: "adaptive", display: "summarized" }, effort } });
    const gemini = (level: string) => ({ google: { thinkingConfig: { thinkingLevel: level, includeThoughts: true } } });
    expect(REASONING_PARAMS).toEqual({
      // `reasoning_effort` is refused by OpenAI models that do not reason, and those are sent `none`: it is left out. It takes `max`.
      openai_chat: { none: {}, low: openai("low"), medium: openai("medium"), high: openai("high"), xhigh: openai("xhigh"), max: openai("max") },
      openai_responses: {
        none: {},
        low: openai("low", "auto"),
        medium: openai("medium", "auto"),
        high: openai("high", "auto"),
        xhigh: openai("xhigh", "auto"),
        max: openai("max", "auto"),
      },
      anthropic: {
        none: { anthropic: { thinking: { type: "disabled" } } },
        low: anthropic("low"),
        medium: anthropic("medium"),
        high: anthropic("high"),
        xhigh: anthropic("xhigh"),
        max: anthropic("max"),
      },
      // Gemini's thinking levels cannot switch thinking off: none leaves the option out.
      gemini: { none: {}, low: gemini("low"), medium: gemini("medium"), high: gemini("high"), xhigh: gemini("xhigh"), max: gemini("xhigh") },
    });
  });
});

describe("listModels", () => {
  it("is the provider probe's model list: one GET {baseUrl}/models with the protocol's key header", async () => {
    stub.answer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "alpha" }, { id: "beta" }] }));
    });
    expect(await gateway.listModels({ protocol: "openai_chat", baseUrl: stub.baseUrl, apiKey: KEY })).toEqual(["alpha", "beta"]);
    const req = onlyRequest();
    expect([req.method, req.path, req.headers.authorization]).toEqual(["GET", "/v1/models", `Bearer ${KEY}`]);
  });

  it("fails with a ModelError: 401 is provider_rejected", async () => {
    stub.answer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `bad key ${KEY}` } }));
    });
    const error = await gateway.listModels({ protocol: "anthropic", baseUrl: stub.baseUrl, apiKey: KEY }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ModelError);
    expect(error).toMatchObject({ code: "provider_rejected", upstreamStatus: 401 });
    expect(String((error as Error).message)).not.toContain(KEY);
  });
});

// --- what each protocol's reasoning settings look like on the wire --------------------------------------------------

/** The fields of a request body that carry reasoning settings, as sent. */
function reasoningFields(protocol: Protocol, body: any): Record<string, unknown> {
  const pick = (from: any, keys: string[]) => Object.fromEntries(keys.filter((k) => from?.[k] !== undefined).map((k) => [k, from[k]]));
  switch (protocol) {
    case "openai_chat":
      return pick(body, ["reasoning_effort"]);
    case "openai_responses":
      return pick(body, ["reasoning"]);
    case "anthropic":
      return pick(body, ["thinking", "output_config"]);
    case "gemini":
      return pick(body.generationConfig, ["thinkingConfig"]);
  }
}

/** What provider options become on the wire, as the provider packages document it. */
function onTheWire(protocol: Protocol, params: any): Record<string, unknown> {
  switch (protocol) {
    case "openai_chat":
      return params.openai?.reasoningEffort === undefined ? {} : { reasoning_effort: params.openai.reasoningEffort };
    case "openai_responses":
      return params.openai?.reasoningEffort === undefined
        ? {}
        : { reasoning: { effort: params.openai.reasoningEffort, summary: params.openai.reasoningSummary } };
    case "anthropic":
      return {
        ...(params.anthropic?.thinking ? { thinking: params.anthropic.thinking } : {}),
        ...(params.anthropic?.effort ? { output_config: { effort: params.anthropic.effort } } : {}),
      };
    case "gemini":
      return params.google?.thinkingConfig ? { thinkingConfig: params.google.thinkingConfig } : {};
  }
}
