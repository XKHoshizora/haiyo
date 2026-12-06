import { describe, expect, it } from "vitest";
import { createBreaker } from "../src/images/breaker.ts";
import { DECODED_MAX_BYTES, openaiImages, refusalWords, type ImageOutcome } from "../src/images/engine.ts";

/**
 * Pictures in chat, T3 — the adapter for the site image model (design 2026-12-07 §2, §5, §9) and the site breaker. NO network: the
 * adapter is given a FAKE transport (a `fetch` that answers as the vendor's Image API documents: `POST {baseUrl}/images/generations`,
 * a JSON body, `data[0].b64_json` and `usage` back; an error as `{error: {code, message, …}}`), and every test reads the one request
 * it made. One request per call, never a retry, never a redirect followed; nothing of the prompt, the answer or the vendor's error
 * text is logged.
 */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const PROMPT = "一只淋雨的橘猫 SECRET-PROMPT-zq7";

interface Seen {
  url: string;
  init: RequestInit;
}
type Answer = (seen: Seen) => Response | Promise<Response>;

/** The fake transport: answers every request with `answer`, and keeps what it was sent. */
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
const made = (bytes: Buffer = PNG) => json(200, { created: 1, data: [{ b64_json: bytes.toString("base64"), revised_prompt: "REVISED-zq7" }], usage: { input_tokens: 12, output_tokens: 272, input_tokens_details: { text_tokens: 12, image_tokens: 0 } } });

function engineWith(answer: Answer, over: Partial<Parameters<typeof openaiImages>[0]> = {}) {
  const lines: Array<Record<string, unknown>> = [];
  const log = { info: (d: Record<string, unknown>) => void lines.push(d), warn: (d: Record<string, unknown>) => void lines.push(d) };
  const v = vendor(answer);
  const engine = openaiImages({ baseUrl: "https://gateway.example.test/v1", apiKey: "sk-test-KEY-zq7", model: "gpt-image-2.6-sunburst", size: "1024x1024", quality: "low", log, fetch: v.fetch, ...over });
  const draw = (o: Partial<{ timeoutMs: number; signal: AbortSignal }> = {}): Promise<ImageOutcome> => engine.generate(PROMPT, { timeoutMs: 5000, signal: new AbortController().signal, safetyId: "abc123", ...o });
  return { draw, calls: v.calls, lines };
}

describe("the request", () => {
  it("is ONE POST to {baseUrl}/images/generations with the key as a bearer and the documented body: the model, the prompt, one picture, the size, the quality tier, a hashed safety identifier", async () => {
    const { draw, calls, lines } = engineWith(() => made());
    const out = await draw();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://gateway.example.test/v1/images/generations");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.redirect).toBe("error");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sk-test-KEY-zq7");
    expect(headers["content-type"]).toBe("application/json");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ model: "gpt-image-2.6-sunburst", prompt: PROMPT, size: "1024x1024", quality: "low", n: 1 });
    expect(out).toMatchObject({ kind: "made", usage: { inputTokens: 12, outputTokens: 272, totalTokens: 284 } });
    if (out.kind !== "made") throw new Error("not made");
    expect(out.bytes.equals(PNG)).toBe(true);
    // One line: the model, the outcome class, the time, the vendor's token counts — never the prompt, the revised prompt or the key.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ metric: "image_request", model: "gpt-image-2.6-sunburst", outcome: "made", inputTokens: 12, outputTokens: 272 });
    expect(JSON.stringify(lines)).not.toMatch(/zq7/);
  });

  it("a usage that reports output tokens alone still keeps them (what a picture's price is measured from); one with neither has none", async () => {
    const only = engineWith(() => json(200, { created: 1, data: [{ b64_json: PNG.toString("base64") }], usage: { output_tokens: 272 } }));
    expect(await only.draw()).toMatchObject({ kind: "made", usage: { outputTokens: 272 } });
    expect(only.lines[0]).toMatchObject({ outputTokens: 272 });
    const none = await engineWith(() => json(200, { created: 1, data: [{ b64_json: PNG.toString("base64") }], usage: {} })).draw();
    expect(none.kind === "made" && none.usage).toBeFalsy();
  });

  it("a base address with a trailing slash posts to the same place; the configured quality and size go out as set", async () => {
    const { draw, calls } = engineWith(() => made(), { baseUrl: "https://proxy.example.test/v1/", quality: "max", size: "1536x1024" });
    await draw();
    expect(calls[0]!.url).toBe("https://proxy.example.test/v1/images/generations");
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({ quality: "max", size: "1536x1024" });
    // The hashed safety identifier goes out only when configured.
    const withId = engineWith(() => made(), { safetyIdentifier: true });
    await withId.draw();
    expect(JSON.parse(withId.calls[0]!.init.body as string).safety_identifier).toBe("abc123");
  });
});

describe("what the vendor answers", () => {
  it("a moderation refusal is `refused` with its categories, cleaned; the vendor's message is never kept or logged", async () => {
    const { draw, calls, lines } = engineWith(() => json(400, { error: { code: "moderation_blocked", type: "user_error", message: "Your request was rejected SECRET-zq7", moderation_details: { categories: ["sexual", "Violence/Graphic", "<script>"] } } }));
    expect(await draw()).toEqual({ kind: "refused", category: "sexual,violence/graphic" });
    expect(calls).toHaveLength(1); // never sent again
    expect(lines[0]).toMatchObject({ outcome: "refused", http: 400 });
    expect(JSON.stringify(lines)).not.toMatch(/zq7|rejected/);
    // A refusal without categories is still a refusal.
    expect(await engineWith(() => json(400, { error: { code: "moderation_blocked" } })).draw()).toEqual({ kind: "refused", category: "" });
  });

  it("any other error status is `failed` (the vendor answered: nothing was made), told apart for the operator — the key or account refused, busy, other", async () => {
    for (const [status, reason] of [[401, "account"], [402, "account"], [403, "account"], [429, "busy"], [503, "busy"], [500, "status"], [400, "status"], [404, "status"]] as const) {
      const { draw, lines, calls } = engineWith(() => json(status, { error: { code: "x", message: "SECRET-zq7" } }));
      expect(await draw(), String(status)).toEqual({ kind: "failed", reason, http: status });
      expect(calls).toHaveLength(1);
      expect(lines[0]).toMatchObject({ outcome: "failed", reason, http: status });
      expect(JSON.stringify(lines)).not.toMatch(/zq7/);
    }
  });

  it("a 200 with nothing usable is `failed`: no JSON, no data, no base64, bytes that are not base64, a URL instead of data", async () => {
    const bad: Array<[string, Answer]> = [
      ["bad_json", () => new Response("<html>oops", { status: 200 })],
      ["no_image", () => json(200, { created: 1, data: [] })],
      ["no_image", () => json(200, { created: 1 })],
      ["no_image", () => json(200, { data: [{ url: "https://example.test/x.png" }] })],
      ["no_image", () => json(200, { data: [{ b64_json: "" }] })],
      ["no_image", () => json(200, { data: [{ b64_json: "@@not base64@@" }] })],
      ["no_image", () => json(200, [1, 2, 3])],
    ];
    for (const [reason, answer] of bad) expect(await engineWith(answer).draw(), reason).toEqual({ kind: "failed", reason });
  });

  it("a picture above the decoded limit, or a body above what one picture can take, is `failed` (too_large) without being kept", async () => {
    expect(DECODED_MAX_BYTES).toBe(20 * 1024 * 1024);
    const big = Buffer.alloc(3000, 1);
    expect(await engineWith(() => made(big), { maxDecodedBytes: 2000 }).draw()).toEqual({ kind: "failed", reason: "too_large" });
    // The body is cut off as it is read: its base64 can be at most 4/3 of the limit, plus the JSON around it.
    expect(await engineWith(() => new Response("x".repeat(50_000), { status: 200 }), { maxDecodedBytes: 2000 }).draw()).toEqual({ kind: "failed", reason: "too_large" });
    expect(await engineWith(() => made(big), { maxDecodedBytes: 3000 }).draw()).toMatchObject({ kind: "made" });
  });

  it("no answer in time is `unknown` (timeout); the reply's own abort is `unknown` (aborted); a broken connection is `unknown` (network): the request left, its outcome is not known", async () => {
    const never: Answer = (seen) => new Promise((_resolve, reject) => seen.init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    const slow = engineWith(never);
    expect(await slow.draw({ timeoutMs: 30 })).toEqual({ kind: "unknown", reason: "timeout" });
    expect(slow.lines[0]).toMatchObject({ outcome: "unknown", reason: "timeout" });
    const stop = new AbortController();
    const stopped = engineWith(never).draw({ signal: stop.signal });
    stop.abort();
    expect(await stopped).toEqual({ kind: "unknown", reason: "aborted" });
    expect(await engineWith(() => Promise.reject(new TypeError("fetch failed SECRET-zq7"))).draw()).toEqual({ kind: "unknown", reason: "network" });
  });

  it("a body that stops arriving is cut at the time limit too", async () => {
    const stalled: Answer = (seen) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"data":[{"b64_json":"'));
            seen.init.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
          },
        }),
        { status: 200 },
      );
    expect(await engineWith(stalled).draw({ timeoutMs: 30 })).toEqual({ kind: "unknown", reason: "timeout" });
  });
});

describe("the owner's words for a refusal's category", () => {
  it("names the vendor's categories it knows in Chinese, and says nothing of one it does not", () => {
    expect(refusalWords("sexual")).toBe("色情");
    expect(refusalWords("sexual,violence/graphic")).toBe("色情、暴力");
    expect(refusalWords("self-harm")).toBe("自残");
    expect(refusalWords("something_new")).toBe("");
    expect(refusalWords("")).toBe("");
    expect(refusalWords(null)).toBe("");
  });
});

describe("the site breaker", () => {
  const cfg = { window: 10, share: 0.2, refusals: 3, refusalsWithinMs: 600_000, openMs: 1_800_000 };

  it("opens when refusals and errors are more than the share of the last `window` dispatches, stays open for `openMs`, then starts afresh", () => {
    let now = 0;
    const b = createBreaker(cfg, () => now);
    expect(b.allows()).toBe(true);
    // Errors spread out (no refusal burst): 2 of 10 is the share itself — still closed; the third is more than it.
    for (const outcome of ["error", "ok", "ok", "ok", "error", "ok", "ok", "ok", "ok", "ok"] as const) expect(b.record(outcome)).toBe(false);
    expect(b.allows()).toBe(true);
    expect(b.record("error")).toBe(false); // the first error fell out of the window: 2 of the last 10 again
    expect(b.record("error")).toBe(true);
    expect(b.allows()).toBe(false);
    now += 1_799_999;
    expect(b.allows()).toBe(false);
    now += 1;
    expect(b.allows()).toBe(true);
    // Afresh: what opened it is forgotten.
    expect(b.record("error")).toBe(false);
    expect(b.allows()).toBe(true);
  });

  it("opens on `refusals` safety refusals within `refusalsWithinMs`, whatever else was drawn; refusals spread wider do not", () => {
    let now = 0;
    const wide = createBreaker({ ...cfg, window: 1000 }, () => now);
    for (let i = 0; i < 3; i++) {
      expect(wide.record("refused")).toBe(false);
      now += 400_000;
    }
    expect(wide.allows()).toBe(true);
    now = 0;
    const burst = createBreaker({ ...cfg, window: 1000 }, () => now);
    for (let i = 0; i < 50; i++) burst.record("ok");
    expect(burst.record("refused")).toBe(false);
    now += 1000;
    expect(burst.record("refused")).toBe(false);
    now += 1000;
    expect(burst.record("refused")).toBe(true);
    expect(burst.allows()).toBe(false);
  });
});
