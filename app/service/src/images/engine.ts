/**
 * The image engine (pictures in chat, design 2026-12-07 §2, §5): one interface, `generate`, behind which the site's ONE image model
 * is called — OpenAI's Image API (`POST {baseUrl}/images/generations`), a model that answers with image DATA (base64), priced by the
 * vendor per image token. It is injected (app.ts `Deps.imageEngine`): tests give a fake, and the adapter itself takes its transport
 * (`fetch`), so no test reaches a vendor.
 *
 * ONE request per call: no retry here or anywhere above (neither vendor documents an idempotency key, so a second request could be a
 * second picture and a second bill), no redirect followed, the body read up to what one picture can take. It never throws for
 * anything the vendor or the network does: every ending is one of four kinds (`ImageOutcome`) —
 *   made     the picture's bytes, decoded from base64 (at most `DECODED_MAX_BYTES`), with the vendor's token counts when it gave them;
 *   refused  the vendor's moderation refused the prompt (`error.code` `moderation_blocked`): its categories, cleaned;
 *   failed   the vendor ANSWERED and nothing was made: an error status, or a 200 with nothing usable;
 *   unknown  the request left and no answer came — the time limit, the reply's own abort, a broken connection: whether a picture
 *            was made (and billed) is not known, and it is never asked again.
 * Logged: one line a call — the model's id, the outcome class, a reason, the status, the time, the vendor's token counts and the size
 * of the picture. NEVER the prompt, the vendor's revised prompt, its error text, the key or any byte of the picture.
 */

/** The most bytes a decoded picture may have (design §8): 20 MB. */
export const DECODED_MAX_BYTES = 20 * 1024 * 1024;

export type ImageOutcome =
  /** `usage`: the vendor's token counts, each only when it gave it (absent when it gave none). */
  | { kind: "made"; bytes: Buffer; usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } }
  | { kind: "refused"; category: string }
  | { kind: "failed"; reason: "account" | "busy" | "status" | "bad_json" | "no_image" | "too_large"; http?: number }
  | { kind: "unknown"; reason: "timeout" | "aborted" | "network" };

/** One picture handed to an engine with the prompt (design 2026-12-09, docs/design/2026-12-09-pictures-see-pictures.md): its bytes and its type. */
export interface ImageInput {
  bytes: Buffer;
  mime: string;
}

export interface ImageEngine {
  /** The site model's id (`IMAGES.model.id`): the one thing of a request its log line names. */
  readonly model: string;
  /**
   * `prompt` to the vendor, once. `timeoutMs`: the most this request may take, body included; `signal`: the reply's own (its owner's
   * stop, the service closing, the worker's tool timer). `safetyId`: an opaque hash standing for the human who asked (never an id of
   * ours, never a name), which the vendor's abuse handling may read. `onProgress`: how far the vendor says it is (0..1), for an engine
   * whose vendor reports it — called as it reports, never after the call settles; an engine that hears nothing never calls it (the
   * OpenAI adapter: its answer carries no progress, measured 2026-12-08, so it asks for none). `inputs`: the pictures the prompt is
   * about, in the order the Agent listed them (the prompt refers to them in that order) — only ever handed to the engine that takes
   * pictures (`Pictures.edit`); absent, the request is the one it always was.
   */
  generate(prompt: string, o: { signal: AbortSignal; timeoutMs: number; safetyId: string; onProgress?: (progress: number) => void; inputs?: readonly ImageInput[] }): Promise<ImageOutcome>;
}

/** Where an engine says how a call went: counts, classes and status codes only. */
export interface ImageEngineLog {
  info(details: Record<string, unknown>, msg: string): void;
  warn(details: Record<string, unknown>, msg: string): void;
}

export interface OpenAiImagesOptions {
  baseUrl: string;
  apiKey: string;
  /** The upstream model name, and its id for the log (default the same). */
  model: string;
  id?: string;
  size: string;
  quality: string;
  /** Send `safety_identifier` (default false: a gateway may not take it). */
  safetyIdentifier?: boolean;
  log: ImageEngineLog;
  /** The transport (default the global `fetch`). Tests give a fake. */
  fetch?: typeof globalThis.fetch;
  /** The decoded limit (default `DECODED_MAX_BYTES`). Tests lower it. */
  maxDecodedBytes?: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);

/** One of the vendor's moderation categories as kept: lower case, its letters, digits and `/ _ -` only, at most 30 characters; else dropped. */
const cleanCategory = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const c = v.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9/_-]{0,29}$/.test(c) ? c : null;
};

/** The categories of a moderation refusal (`error.moderation_details.categories`), cleaned and joined by `,` (at most 60 characters: the record's column). */
function categoriesOf(error: Record<string, unknown>): string {
  const details = isRecord(error.moderation_details) ? error.moderation_details.categories : undefined;
  const list = Array.isArray(details) ? details.flatMap((c) => cleanCategory(c) ?? []) : [];
  let out = "";
  for (const c of [...new Set(list)]) {
    const next = out === "" ? c : `${out},${c}`;
    if (next.length > 60) break;
    out = next;
  }
  return out;
}

/**
 * What the owner is told a refusal was for (「服务商拒绝（{类别}）」): the vendor's categories this service knows, in Chinese, joined by
 * 「、」 — by the category's first part (`violence/graphic` is 暴力). One it does not know says nothing ("" when none is known: the line
 * is then said without a category).
 */
const CATEGORY_WORDS: Readonly<Record<string, string>> = {
  sexual: "色情",
  violence: "暴力",
  "self-harm": "自残",
  hate: "仇恨",
  harassment: "骚扰",
  illicit: "违法",
};
export function refusalWords(category: string | null): string {
  if (!category) return "";
  const words = category.split(",").flatMap((c) => {
    const head = c.split("/")[0]!;
    return Object.hasOwn(CATEGORY_WORDS, head) ? [CATEGORY_WORDS[head]!] : [];
  });
  return [...new Set(words)].join("、");
}

/** `res`'s body as text, or null once more than `max` bytes have come (the rest is not read). */
async function cappedText(res: Response, max: number): Promise<string | null> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

/** Strict base64 (the standard alphabet, padded or not): what a vendor's `b64_json` is. */
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * The adapter for OpenAI's Image API. The request, as documented for its image models:
 *   POST {baseUrl}/images/generations
 *   authorization: Bearer {key} · content-type: application/json
 *   {"model", "prompt", "size", "quality", "n": 1}   (+ "safety_identifier" only when configured)
 * (moderation and the output format are left at the vendor's defaults — the service re-encodes whatever comes, and reads the picture's
 * real dimensions from its bytes: the controller's probe of 2026-12-07 asked 1024x1024 and was sent 1536x1024).
 * The answer, as that probe saw it: `{"created", "data": [{"b64_json": "…"}], "usage": {"input_tokens", "output_tokens",
 * "input_tokens_details"}}` (`total_tokens` is read when given); an error:
 * `{"error": {"code", "message", "moderation_details": {"categories": […]}}}` with an error status.
 */
export function openaiImages(o: OpenAiImagesOptions): ImageEngine {
  const fetch = o.fetch ?? globalThis.fetch;
  const id = o.id ?? o.model;
  const url = `${o.baseUrl.replace(/\/+$/, "")}/images/generations`;
  const maxDecoded = o.maxDecodedBytes ?? DECODED_MAX_BYTES;
  // Base64 is 4 characters for 3 bytes; and room for the JSON around it (the revised prompt, the usage).
  const maxBody = Math.ceil((maxDecoded * 4) / 3) + 16_384;
  return {
    model: id,
    async generate(prompt, { signal, timeoutMs, safetyId }) {
      const started = performance.now();
      const timeout = AbortSignal.timeout(timeoutMs);
      let out: ImageOutcome;
      let http: number | undefined;
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${o.apiKey}` },
          body: JSON.stringify({ model: o.model, prompt, size: o.size, quality: o.quality, n: 1, ...(o.safetyIdentifier === true ? { safety_identifier: safetyId } : {}) }),
          signal: AbortSignal.any([signal, timeout]),
          redirect: "error",
        });
        http = res.status;
        if (res.status !== 200) {
          // An error: only its code and, for a moderation refusal, its categories are read — its message never.
          const text = await cappedText(res, 65_536).catch(() => null);
          let error: Record<string, unknown> = {};
          try {
            const body: unknown = text === null ? null : JSON.parse(text);
            if (isRecord(body) && isRecord(body.error)) error = body.error;
          } catch {
            // (Not JSON: an error status with no code.)
          }
          if (error.code === "moderation_blocked") out = { kind: "refused", category: categoriesOf(error) };
          else out = { kind: "failed", reason: res.status === 401 || res.status === 402 || res.status === 403 ? "account" : res.status === 429 || res.status === 503 ? "busy" : "status", http: res.status };
        } else {
          const text = await cappedText(res, maxBody);
          if (text === null) out = { kind: "failed", reason: "too_large" };
          else out = read(text, maxDecoded);
        }
      } catch {
        out = timeout.aborted && !signal.aborted ? { kind: "unknown", reason: "timeout" } : signal.aborted ? { kind: "unknown", reason: "aborted" } : { kind: "unknown", reason: "network" };
      }
      const ms = Math.round(performance.now() - started);
      const details = {
        metric: "image_request",
        model: id,
        outcome: out.kind,
        ...("reason" in out ? { reason: out.reason } : {}),
        ...(http === undefined ? {} : { http }),
        ms,
        ...(out.kind === "made" ? { bytes: out.bytes.length, ...(out.usage ?? {}) } : {}),
      };
      // The site's key or account refused is the operator's to mend: said at warn.
      if (out.kind === "failed" && out.reason === "account") o.log.warn(details, "pictures: the vendor refused the site's key or account (check the key, the credits and the spending limit)");
      else o.log.info(details, "pictures: the vendor was asked for one picture");
      return out;
    },
  };
}

/** A 200's body: the first picture's bytes and the usage, or why there is none. */
function read(text: string, maxDecoded: number): ImageOutcome {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { kind: "failed", reason: "bad_json" };
  }
  const first = isRecord(body) && Array.isArray(body.data) ? body.data[0] : undefined;
  const b64 = isRecord(first) && typeof first.b64_json === "string" ? first.b64_json : "";
  if (b64 === "" || !BASE64.test(b64)) return { kind: "failed", reason: "no_image" };
  // (Checked before decoding: 4 characters are 3 bytes.)
  if (Math.floor((b64.length * 3) / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0) > maxDecoded) return { kind: "failed", reason: "too_large" };
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length === 0) return { kind: "failed", reason: "no_image" };
  const u = isRecord(body) && isRecord(body.usage) ? body.usage : null;
  const input = u ? count(u.input_tokens) : null;
  const output = u ? count(u.output_tokens) : null;
  const total = u ? count(u.total_tokens) : null;
  // (Each count kept as given: `output_tokens` alone is still what a picture's price is measured from.)
  const usage = { ...(input !== null ? { inputTokens: input } : {}), ...(output !== null ? { outputTokens: output } : {}), ...(total !== null ? { totalTokens: total } : input !== null && output !== null ? { totalTokens: input + output } : {}) };
  return { kind: "made", bytes, ...(Object.keys(usage).length > 0 ? { usage } : {}) };
}
