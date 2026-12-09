import { BASE64, cappedText, cleanCategory, count, DECODED_MAX_BYTES, isRecord, said, thrownOutcome, type ImageEngine, type ImageEngineLog, type ImageOutcome } from "./engine.ts";
import { keyNow, type KeySource } from "../site-keys.ts";
import { fitTogether } from "./fit.ts";

/**
 * The Gemini adapter (design 2026-12-09, docs/design/2026-12-09-pictures-see-pictures.md, Engine): the main engine for a drawing made
 * FROM pictures. One request per call, never a retry, no redirect followed, the body read up to what one picture can take; it never
 * throws for anything the vendor or the network does (`ImageOutcome`, engine.ts).
 *
 * The request, as the Gemini API documents `generateContent`:
 *   POST {baseUrl}/models/{model}:generateContent        x-goog-api-key: {key} (a header: never in the address)
 *   { "contents": [{ "role": "user", "parts": [ {"text": prompt}, {"inlineData": {"mimeType", "data"}}, … ] }],
 *     "generationConfig": { "responseModalities": ["TEXT", "IMAGE"] } }
 * The prompt exactly as the chat model wrote it, then the pictures in the order it listed them — no label, no role, no word of ours.
 *
 * The answer's picture: the first `inlineData` part, not marked a thought, of a candidate. The vendor's words beside it are never kept.
 * A block reason on the prompt (`promptFeedback.blockReason`) or a candidate ended for safety: `refused`. No picture: `failed`.
 *
 * Before sending, the pictures are made to fit what the API documents for one request with inline data — 20 MB in all
 * (`GEMINI_REQUEST_MAX_BYTES`), which they share (fit.ts `fitTogether`): nothing is scaled while the request fits.
 *
 * Logged: one line a call, counts and classes only — never the prompt, the vendor's text, the key or a byte.
 */

/** The most one request with inline data may be, as the Gemini API documents it: 20 MB, everything in it counted. */
export const GEMINI_REQUEST_MAX_BYTES = 20 * 1024 * 1024;
/** The picture types the API documents for inline data that this service stores (it stores no HEIC or HEIF). */
const MIMES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp"]);
/** The request's own JSON around the prompt and the pictures, in bytes: its fixed frame, and each part's. */
const FRAME_BYTES = 256;
const PART_BYTES = 64;

export interface GeminiImagesOptions {
  /** The API's address with its version segment (`…/v1beta`). */
  baseUrl: string;
  /** Where the key is read at each request (src/site-keys.ts), or the key itself. */
  apiKey: KeySource;
  /** The upstream model name, and the record's model. */
  model: string;
  log: ImageEngineLog;
  /** The transport (default the global `fetch`). Tests give a fake. */
  fetch?: typeof globalThis.fetch;
  /** The decoded limit of the answer (default `DECODED_MAX_BYTES`). */
  maxDecodedBytes?: number;
  /** The request's limit (default `GEMINI_REQUEST_MAX_BYTES`). Tests lower it. */
  maxRequestBytes?: number;
}

/** The endings of a candidate that are the vendor's refusal of what it drew. */
const SAFETY_ENDINGS: ReadonlySet<string> = new Set(["SAFETY", "IMAGE_SAFETY", "PROHIBITED_CONTENT", "IMAGE_PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION", "IMAGE_RECITATION"]);

export function geminiImages(o: GeminiImagesOptions): ImageEngine {
  const fetch = o.fetch ?? globalThis.fetch;
  const url = `${o.baseUrl.replace(/\/+$/, "")}/models/${encodeURIComponent(o.model)}:generateContent`;
  const maxDecoded = o.maxDecodedBytes ?? DECODED_MAX_BYTES;
  const maxBody = Math.ceil((maxDecoded * 4) / 3) + 65_536;
  const maxRequest = o.maxRequestBytes ?? GEMINI_REQUEST_MAX_BYTES;
  return {
    model: o.model,
    async generate(prompt, { signal, timeoutMs, inputs = [] }) {
      const started = performance.now();
      const timeout = AbortSignal.timeout(timeoutMs);
      let out: ImageOutcome;
      let http: number | undefined;
      // The key as it is now. None (it was cleared since the reply was offered the tool): nothing is sent — the site's account to mend.
      const key = keyNow(o.apiKey);
      if (key === null) {
        out = { kind: "failed", reason: "account" };
        said(o.log, o.model, out, { http, ms: 0, inputs: inputs.length });
        return out;
      }
      try {
        // What the pictures may be together: the request's limit less the prompt and the frame, as the bytes base64 makes four of three of.
        const room = maxRequest - FRAME_BYTES - Buffer.byteLength(JSON.stringify(prompt)) - PART_BYTES * inputs.length;
        const pictures = await fitTogether(inputs, { totalBytes: Math.max(0, Math.floor((room * 3) / 4) - 3 * inputs.length), mimes: MIMES });
        const parts = [{ text: prompt }, ...pictures.map((p) => ({ inlineData: { mimeType: p.mime, data: p.bytes.toString("base64") } }))];
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: { responseModalities: ["TEXT", "IMAGE"] } }),
          signal: AbortSignal.any([signal, timeout]),
          redirect: "error",
        });
        http = res.status;
        if (res.status !== 200) {
          // An error status: nothing of its body is read.
          await res.body?.cancel().catch(() => {});
          out = { kind: "failed", reason: res.status === 401 || res.status === 402 || res.status === 403 ? "account" : res.status === 429 || res.status === 503 ? "busy" : "status", http: res.status };
        } else {
          const text = await cappedText(res, maxBody);
          out = text === null ? { kind: "failed", reason: "too_large" } : read(text, maxDecoded);
        }
      } catch (err) {
        out = thrownOutcome(err, timeout, signal);
      }
      said(o.log, o.model, out, { http, ms: Math.round(performance.now() - started), inputs: inputs.length });
      return out;
    },
  };
}

/** A 200's body: the picture and the usage, a refusal, or why there is no picture. */
function read(text: string, maxDecoded: number): ImageOutcome {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { kind: "failed", reason: "bad_json" };
  }
  if (!isRecord(body)) return { kind: "failed", reason: "no_image" };
  const blocked = isRecord(body.promptFeedback) ? body.promptFeedback.blockReason : undefined;
  if (typeof blocked === "string" && blocked !== "" && blocked !== "BLOCK_REASON_UNSPECIFIED") return { kind: "refused", category: cleanCategory(blocked) ?? "" };
  const candidates = Array.isArray(body.candidates) ? body.candidates.filter(isRecord) : [];
  const unsafe = candidates.map((c) => c.finishReason).find((r): r is string => typeof r === "string" && SAFETY_ENDINGS.has(r));
  if (unsafe !== undefined) return { kind: "refused", category: cleanCategory(unsafe) ?? "" };
  let b64 = "";
  for (const c of candidates) {
    const parts = isRecord(c.content) && Array.isArray(c.content.parts) ? c.content.parts : [];
    const found = parts.find((part) => isRecord(part) && part.thought !== true && isRecord(part.inlineData) && typeof part.inlineData.data === "string");
    if (found !== undefined) {
      b64 = ((found as Record<string, unknown>).inlineData as Record<string, string>).data!;
      break;
    }
  }
  if (b64 === "" || !BASE64.test(b64)) return { kind: "failed", reason: "no_image" };
  if (Math.floor((b64.length * 3) / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0) > maxDecoded) return { kind: "failed", reason: "too_large" };
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length === 0) return { kind: "failed", reason: "no_image" };
  const meta = isRecord(body.usageMetadata) ? body.usageMetadata : null;
  const input = meta ? count(meta.promptTokenCount) : null;
  const output = meta ? count(meta.candidatesTokenCount) : null;
  const total = meta ? count(meta.totalTokenCount) : null;
  const usage = { ...(input !== null ? { inputTokens: input } : {}), ...(output !== null ? { outputTokens: output } : {}), ...(total !== null ? { totalTokens: total } : input !== null && output !== null ? { totalTokens: input + output } : {}) };
  return { kind: "made", bytes, ...(Object.keys(usage).length > 0 ? { usage } : {}) };
}
