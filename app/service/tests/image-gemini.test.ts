import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { openaiImages, type ImageInput, type ImageOutcome } from "../src/images/engine.ts";
import { decodes, fitInput } from "../src/images/fit.ts";
import { GEMINI_REQUEST_MAX_BYTES, geminiImages } from "../src/images/gemini.ts";
import { exifWithGps, GPS_MARK, jpegWithGps, meanColour, plainPng } from "./helpers/images.ts";

/**
 * The picture engine sees the pictures (docs/design/2026-12-09-pictures-see-pictures.md), task 2 — the two adapters that take pictures
 * with the prompt, and the scaling down of one that is larger than its engine accepts. NO network: each adapter is given a FAKE
 * transport that answers as its vendor documents, and every test reads the one request it made. Every picture is made here.
 */
const PROMPT = "第一张里的人穿上第二张里圈出来的那件 SECRET-PROMPT-zq7";
const OUT = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

interface Seen {
  url: string;
  init: RequestInit;
}
type Answer = (seen: Seen) => Response | Promise<Response>;
function vendor(answer: Answer) {
  const calls: Seen[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const seen = { url: String(url), init: init ?? {} };
    calls.push(seen);
    return answer(seen);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const candidate = (parts: unknown[], finishReason = "STOP") => ({ content: { role: "model", parts }, finishReason });
const picture = (bytes: Buffer = OUT) => ({ inlineData: { mimeType: "image/png", data: bytes.toString("base64") } });
const made = () => json(200, { candidates: [candidate([{ text: "VENDOR-WORDS-zq7" }, picture()])], usageMetadata: { promptTokenCount: 2260, candidatesTokenCount: 1120, totalTokenCount: 3380 } });

function gemini(answer: Answer, over: Partial<Parameters<typeof geminiImages>[0]> = {}) {
  const lines: Array<Record<string, unknown>> = [];
  const log = { info: (d: Record<string, unknown>) => void lines.push(d), warn: (d: Record<string, unknown>) => void lines.push(d) };
  const v = vendor(answer);
  const engine = geminiImages({ baseUrl: "https://generativelanguage.example.test/v1beta/", apiKey: "g-test-KEY-zq7", model: "gemini-nano-banana-3", log, fetch: v.fetch, ...over });
  const draw = (inputs: ImageInput[], o: Partial<{ timeoutMs: number; signal: AbortSignal }> = {}): Promise<ImageOutcome> =>
    engine.generate(PROMPT, { timeoutMs: 5000, signal: new AbortController().signal, safetyId: "abc123", inputs, ...o });
  return { engine, draw, calls: v.calls, lines };
}
/** Whether `sent` is the picture `original` (re-encoded, never the very bytes: every picture goes through sharp) — its size and colour. */
async function same(sent: Buffer, original: Buffer): Promise<boolean> {
  const [a, b] = [await sharp(sent).metadata(), await sharp(original).metadata()];
  const [x, y] = [await meanColour(sent), await meanColour(original)];
  // (A lossy type moves a colour by a step or two.)
  return a.width === b.width && a.height === b.height && x.every((c, i) => Math.abs(c - y[i]!) <= 3);
}
/** A phone photo nothing compresses: `width` × `height` of noise as a JPEG stored sideways (orientation 6), with the GPS EXIF. */
async function noisyPhone(width: number, height: number): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
  const plain = await sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), exifWithGps()]);
  const app1 = Buffer.alloc(4);
  app1.writeUInt16BE(0xffe1, 0);
  app1.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([plain.subarray(0, 2), app1, payload, plain.subarray(2)]);
}
/** A picture nothing compresses: `side` × `side` of noise, as a PNG. */
const noise = (side: number): Promise<Buffer> => {
  const raw = Buffer.alloc(side * side * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
  return sharp(raw, { raw: { width: side, height: side, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
};

describe("Gemini: the request", () => {
  it("is ONE POST to {baseUrl}/models/{model}:generateContent, the key in a header (never the address): the prompt untouched, then each picture as inlineData in the order handed, text and image asked back", async () => {
    const [a, b] = [await plainPng(40, 60, "#808080"), await plainPng(60, 40, "#cc9933")];
    const { draw, calls, lines } = gemini(() => made());
    const out = await draw([{ bytes: a, mime: "image/png" }, { bytes: b, mime: "image/png" }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://generativelanguage.example.test/v1beta/models/gemini-nano-banana-3:generateContent");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.redirect).toBe("error");
    expect(calls[0]!.init.headers).toEqual({ "content-type": "application/json", "x-goog-api-key": "g-test-KEY-zq7" });
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(body).toEqual({
      contents: [{ role: "user", parts: [{ text: PROMPT }, { inlineData: { mimeType: "image/png", data: expect.any(String) } }, { inlineData: { mimeType: "image/png", data: expect.any(String) } }] }],
      generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
    });
    expect(await same(Buffer.from(body.contents[0].parts[1].inlineData.data, "base64"), a)).toBe(true);
    expect(await same(Buffer.from(body.contents[0].parts[2].inlineData.data, "base64"), b)).toBe(true);
    expect(out).toMatchObject({ kind: "made", usage: { inputTokens: 2260, outputTokens: 1120, totalTokens: 3380 } });
    if (out.kind !== "made") throw new Error("not made");
    expect(out.bytes.equals(OUT)).toBe(true);
    // One line: the model, the outcome, how many pictures went, the counts — never the prompt, the vendor's words, the key or a byte.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ metric: "image_request", model: "gemini-nano-banana-3", outcome: "made", inputs: 2, outputTokens: 1120 });
    expect(JSON.stringify(lines)).not.toMatch(/zq7/);
  });
});

describe("Gemini: what the vendor answers", () => {
  it("the first picture part that is not a thought is the picture; its words are never kept", async () => {
    const { draw } = gemini(() => json(200, { candidates: [candidate([{ text: "…" }, { thought: true, ...picture(Buffer.from("thought")) }, picture()])] }));
    const out = await draw([{ bytes: await plainPng(8, 8), mime: "image/png" }]);
    if (out.kind !== "made") throw new Error(JSON.stringify(out));
    expect(out.bytes.equals(OUT)).toBe(true);
    expect(out.usage).toBeUndefined();
  });

  it("a blocked prompt, or a candidate ended for safety, is `refused` with the vendor's reason cleaned", async () => {
    const one = [{ bytes: await plainPng(8, 8), mime: "image/png" }];
    expect(await gemini(() => json(200, { promptFeedback: { blockReason: "PROHIBITED_CONTENT" } })).draw(one)).toEqual({ kind: "refused", category: "prohibited_content" });
    expect(await gemini(() => json(200, { candidates: [candidate([], "IMAGE_SAFETY")] })).draw(one)).toEqual({ kind: "refused", category: "image_safety" });
  });

  it("an error status is `failed`, told apart for the operator; a 200 with no picture, or no JSON, is `failed`; nothing of an error's text is read into the log", async () => {
    const one = [{ bytes: await plainPng(8, 8), mime: "image/png" }];
    expect(await gemini(() => json(403, { error: { message: "KEY-TEXT-zq7" } })).draw(one)).toEqual({ kind: "failed", reason: "account", http: 403 });
    expect(await gemini(() => json(429, {})).draw(one)).toEqual({ kind: "failed", reason: "busy", http: 429 });
    expect(await gemini(() => json(500, {})).draw(one)).toEqual({ kind: "failed", reason: "status", http: 500 });
    expect(await gemini(() => json(200, { candidates: [candidate([{ text: "只有字" }])] })).draw(one)).toEqual({ kind: "failed", reason: "no_image" });
    expect(await gemini(() => new Response("<html>", { status: 200 })).draw(one)).toEqual({ kind: "failed", reason: "bad_json" });
    const refused = gemini(() => json(403, { error: { message: "KEY-TEXT-zq7" } }));
    await refused.draw(one);
    expect(JSON.stringify(refused.lines)).not.toMatch(/zq7/);
  });

  it("no answer in time is `unknown` (timeout); the reply's own abort `unknown` (aborted); a broken connection `unknown` (network)", async () => {
    const one = [{ bytes: await plainPng(8, 8), mime: "image/png" }];
    // (As the real transport: a signal already aborted rejects at once.)
    const never: Answer = ({ init }) => new Promise((_, reject) => (init.signal!.aborted ? reject(new Error("aborted")) : init.signal!.addEventListener("abort", () => reject(new Error("aborted")))));
    expect(await gemini(never).draw(one, { timeoutMs: 30 })).toEqual({ kind: "unknown", reason: "timeout" });
    const stop = new AbortController();
    const waiting = gemini(never).draw(one, { signal: stop.signal });
    stop.abort();
    expect(await waiting).toEqual({ kind: "unknown", reason: "aborted" });
    expect(await gemini(() => Promise.reject(new TypeError("fetch failed"))).draw(one)).toEqual({ kind: "unknown", reason: "network" });
  });
});

describe("a picture larger than the engine accepts is scaled down before it is sent — never more than needed", () => {
  it("fitInput: under the limit and of a type the engine takes, the same picture at its own size and type; over it, the same picture smaller, its shape kept, as large as fits", async () => {
    const small = await plainPng(40, 60);
    const types = new Set(["image/png", "image/jpeg", "image/webp"]);
    const kept = await fitInput({ bytes: small, mime: "image/png" }, { maxBytes: small.length * 2, mimes: types });
    expect(kept.mime).toBe("image/png");
    expect(await same(kept.bytes, small)).toBe(true);
    const big = await noise(256);
    const max = Math.floor(big.length / 3);
    const fitted = await fitInput({ bytes: big, mime: "image/png" }, { maxBytes: max, mimes: types });
    expect(fitted.bytes.length).toBeLessThanOrEqual(max);
    const meta = await sharp(fitted.bytes).metadata();
    expect(fitted.mime).toBe(`image/${meta.format}`);
    expect(meta.width).toBe(meta.height);
    expect(meta.width!).toBeLessThanOrEqual(256);
    // Not more than needed: its side is brought down by about what the limit asks (bytes go with pixels: the root of the ratio), no further.
    expect(meta.width!).toBeGreaterThanOrEqual(Math.floor(256 * Math.sqrt(max / big.length) * 0.9));
  });

  it("fitInput (psm B1, B6): EVERY picture goes through sharp — upright from its orientation tag and without metadata, whether or not it needed scaling", async () => {
    const types = new Set(["image/png", "image/jpeg", "image/webp"]);
    // 160 × 80 stored sideways (orientation 6), a GPS block in its EXIF: upright it is 80 × 160.
    const phone = await noisyPhone(160, 80);
    expect(phone.includes(GPS_MARK, 0, "latin1")).toBe(true);
    for (const maxBytes of [phone.length * 10, Math.floor(phone.length / 2)]) {
      const fitted = await fitInput({ bytes: phone, mime: "image/jpeg" }, { maxBytes, mimes: types });
      expect(fitted.bytes.length).toBeLessThanOrEqual(maxBytes);
      expect(fitted.bytes.includes(GPS_MARK, 0, "latin1")).toBe(false);
      const meta = await sharp(fitted.bytes).metadata();
      expect(meta.exif).toBeUndefined();
      expect(meta.orientation ?? 1).toBe(1);
      // Its shape upright, kept: twice as tall as wide (scaled or not).
      expect(Math.abs(meta.height! - 2 * meta.width!)).toBeLessThanOrEqual(1);
      if (maxBytes > phone.length) expect([meta.width, meta.height]).toEqual([80, 160]);
      else expect(meta.width!).toBeLessThan(80);
    }
  });

  it("decodes (psm B1): what the tool asks before anything is reserved — a picture sharp reads whole is one, a damaged one is not", async () => {
    expect(await decodes(await jpegWithGps(40, 20))).toBe(true);
    expect(await decodes(Buffer.alloc(8192, 7))).toBe(false);
    // A PNG whose header is whole and whose pixels are not.
    const png = await plainPng(64, 64);
    expect(await decodes(png.subarray(0, Math.floor(png.length / 2)))).toBe(false);
  });

  it("fitInput: a type the engine does not take (a GIF) goes as a still PNG of the same size", async () => {
    const gif = await sharp({ create: { width: 30, height: 20, channels: 3, background: "#ff0000" } }).gif().toBuffer();
    const fitted = await fitInput({ bytes: gif, mime: "image/gif" }, { maxBytes: 1_000_000, mimes: new Set(["image/png", "image/jpeg", "image/webp"]) });
    expect(fitted.mime).toBe("image/png");
    expect(await sharp(fitted.bytes).metadata()).toMatchObject({ format: "png", width: 30, height: 20 });
  });

  it("Gemini documents one limit for the whole request (20 MB): the pictures share it, and a request over it goes out under it", async () => {
    expect(GEMINI_REQUEST_MAX_BYTES).toBe(20 * 1024 * 1024);
    const big = await noise(256);
    const small = await plainPng(40, 60);
    // (The limit lowered for the test: both pictures and the prompt must fit a request of the first one's size.)
    const { draw, calls } = gemini(() => made(), { maxRequestBytes: big.length });
    expect(await draw([{ bytes: big, mime: "image/png" }, { bytes: small, mime: "image/png" }])).toMatchObject({ kind: "made" });
    const body = calls[0]!.init.body as string;
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(big.length);
    const parts = JSON.parse(body).contents[0].parts as Array<{ inlineData?: { mimeType: string; data: string } }>;
    // The small one went at its own size; the large one smaller, still a picture.
    expect(await same(Buffer.from(parts[2]!.inlineData!.data, "base64"), small)).toBe(true);
    const sent = Buffer.from(parts[1]!.inlineData!.data, "base64");
    expect(sent.length).toBeLessThan(big.length);
    expect((await sharp(sent).metadata()).width).toBeLessThanOrEqual(256);
  });

  it("a picture that cannot be decoded to be scaled is `failed` (bad_input): nothing is sent", async () => {
    const { draw, calls } = gemini(() => made(), { maxRequestBytes: 4096 });
    expect(await draw([{ bytes: Buffer.alloc(8192, 7), mime: "image/png" }])).toEqual({ kind: "failed", reason: "bad_input" });
    expect(calls).toHaveLength(0);
  });
});

describe("OpenAI: the request with pictures", () => {
  const openai = (answer: Answer, over: Partial<Parameters<typeof openaiImages>[0]> = {}) => {
    const lines: Array<Record<string, unknown>> = [];
    const log = { info: (d: Record<string, unknown>) => void lines.push(d), warn: (d: Record<string, unknown>) => void lines.push(d) };
    const v = vendor(answer);
    const engine = openaiImages({ baseUrl: "https://api.openai.example.test/v1", apiKey: "sk-test-KEY-zq7", model: "gpt-image-2.6-sunburst", size: "1024x1024", quality: "low", log, fetch: v.fetch, ...over });
    return { engine, calls: v.calls, lines };
  };
  const b64 = () => json(200, { created: 1, data: [{ b64_json: OUT.toString("base64") }], usage: { input_tokens: 1990, output_tokens: 272 } });

  it("is ONE multipart POST to {baseUrl}/images/edits: the model, the prompt untouched, one picture asked, and `image[]` once per picture in the order handed", async () => {
    const [a, b] = [await plainPng(40, 60, "#808080"), await plainPng(60, 40, "#cc9933")];
    const { engine, calls, lines } = openai(() => b64());
    const out = await engine.generate(PROMPT, { timeoutMs: 5000, signal: new AbortController().signal, safetyId: "abc123", inputs: [{ bytes: a, mime: "image/png" }, { bytes: b, mime: "image/webp" }] });
    expect(out).toMatchObject({ kind: "made", usage: { inputTokens: 1990, outputTokens: 272 } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.openai.example.test/v1/images/edits");
    // (No content type of ours: the transport writes the multipart boundary.)
    expect(calls[0]!.init.headers).toEqual({ authorization: "Bearer sk-test-KEY-zq7" });
    const form = calls[0]!.init.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect([form.get("model"), form.get("prompt"), form.get("size"), form.get("quality"), form.get("n")]).toEqual(["gpt-image-2.6-sunburst", PROMPT, "1024x1024", "low", "1"]);
    // psm H1: nothing else is in the form — no persona, no memory, no conversation.
    expect([...new Set(form.keys())].sort()).toEqual(["image[]", "model", "n", "prompt", "quality", "size"]);
    const files = form.getAll("image[]") as File[];
    expect(files.map((f) => [f.type, f.name])).toEqual([["image/png", "image-1.png"], ["image/webp", "image-2.webp"]]);
    expect(await same(Buffer.from(await files[0]!.arrayBuffer()), a)).toBe(true);
    expect(await same(Buffer.from(await files[1]!.arrayBuffer()), b)).toBe(true);
    expect(lines[0]).toMatchObject({ metric: "image_request", outcome: "made", inputs: 2 });
    expect(JSON.stringify(lines)).not.toMatch(/zq7/);
  });

  it("psm B1, B6: a phone photo well under every limit leaves neither adapter with its GPS, and leaves upright", async () => {
    const phone = await jpegWithGps(40, 20);
    const one = [{ bytes: phone, mime: "image/jpeg" }];
    const o = openai(() => b64());
    await o.engine.generate(PROMPT, { timeoutMs: 5000, signal: new AbortController().signal, safetyId: "abc123", inputs: one });
    const file = Buffer.from(await ((o.calls[0]!.init.body as FormData).get("image[]") as File).arrayBuffer());
    expect(file.includes(GPS_MARK, 0, "latin1")).toBe(false);
    expect(await sharp(file).metadata()).toMatchObject({ width: 20, height: 40 });
    const g = gemini(() => made());
    await g.draw(one);
    const sent = Buffer.from(JSON.parse(g.calls[0]!.init.body as string).contents[0].parts[1].inlineData.data, "base64");
    expect(sent.includes(GPS_MARK, 0, "latin1")).toBe(false);
    expect(await sharp(sent).metadata()).toMatchObject({ width: 20, height: 40 });
  });

  it("a picture over what the vendor documents for one (50 MB; lowered here) is scaled down first; without pictures the request is the one it was", async () => {
    const big = await noise(256);
    const { engine, calls } = openai(() => b64(), { maxInputBytes: Math.floor(big.length / 2) });
    await engine.generate(PROMPT, { timeoutMs: 5000, signal: new AbortController().signal, safetyId: "abc123", inputs: [{ bytes: big, mime: "image/png" }] });
    const file = (calls[0]!.init.body as FormData).get("image[]") as File;
    expect(file.size).toBeLessThanOrEqual(Math.floor(big.length / 2));
    await engine.generate(PROMPT, { timeoutMs: 5000, signal: new AbortController().signal, safetyId: "abc123" });
    expect(calls[1]!.url).toBe("https://api.openai.example.test/v1/images/generations");
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ model: "gpt-image-2.6-sunburst", prompt: PROMPT, size: "1024x1024", quality: "low", n: 1 });
  });
});
