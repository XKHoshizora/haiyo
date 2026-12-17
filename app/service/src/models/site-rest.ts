import { createHash } from "node:crypto";
import type { Config, SiteModel } from "../config.ts";
import { siteKey, siteModelSlot, type WithSiteKeys } from "../site-keys.ts";
import { InputTooLong, ModelError, passingFailure, RecordingRefused, type ModelCall, type ModelGateway } from "./gateway.ts";

type Failure = { stamp: string; since: number; until: number; reason: string };
const stamp = (m: Pick<ModelCall, "model" | "protocol" | "baseUrl">, key: string | null) =>
  createHash("sha256").update(JSON.stringify([m.model, m.protocol, m.baseUrl, key])).digest("hex");

/** One app's last failure per physical model. A single ordinary failure has no rest yet (until = 0). */
export class SiteRest {
  private readonly failures = new Map<string, Failure>();
  readonly #config: Pick<Config, "siteModels"> & WithSiteKeys;

  constructor(config: Pick<Config, "siteModels"> & WithSiteKeys, private readonly now = Date.now) {
    this.#config = config;
  }

  private current(m: SiteModel) {
    return stamp(m, siteKey(this.#config, siteModelSlot(m)));
  }

  resting(m: SiteModel): Omit<Failure, "stamp"> | undefined {
    const failure = this.failures.get(m.id);
    if (!failure) return;
    if (failure.stamp !== this.current(m) || (failure.until && failure.until <= this.now())) this.failures.delete(m.id);
    else if (failure.until) return { reason: failure.reason, since: failure.since, until: failure.until };
  }

  private end(call: ModelCall, error?: ModelError) {
    if (call.signal.aborted || error instanceof InputTooLong || error instanceof RecordingRefused) return;
    const id = call.upstreamId!.slice("site:".length);
    if (!error && !this.failures.has(id)) return;
    const m = this.#config.siteModels.find(entry => entry.id === id);
    const route = stamp(call, call.apiKey);
    // A slow call on a previous route cannot put a new key to sleep or clear its failure.
    if (!m || route !== this.current(m)) return;
    if (!error) {
      this.failures.delete(id);
      return;
    }
    const now = this.now();
    const previous = this.resting(m);
    let duration: number;
    if (error.upstreamStatus === 429) {
      const hint = error.retryAfter;
      const ms = !hint ? 60000 : "seconds" in hint ? hint.seconds * 1000 : hint.until - now;
      duration = Math.min(600000, Math.max(10000, ms));
    } else if (error.code === "provider_rejected" || error.code === "model_refused") duration = 600000;
    else if (passingFailure(error.code, error.upstreamStatus)) duration = this.failures.has(id) ? 120000 : 0;
    else return;
    this.failures.set(id, { stamp: route, since: previous?.since ?? now, until: duration ? now + duration : 0, reason: error.code });
  }

  /** Observe only the gateway's final outcome. Consumers can stop iterating as soon as finish arrives. */
  watch(gateway: ModelGateway): ModelGateway {
    const end = this.end.bind(this);
    return {
      listModels: p => gateway.listModels(p),
      async *stream(call, opening) {
        if (!call.upstreamId?.startsWith("site:")) return yield* gateway.stream(call, opening);
        try {
          for await (const event of gateway.stream(call, opening)) {
            if (event.type === "finish") end(call);
            yield event;
          }
        } catch (error) {
          if (error instanceof ModelError) end(call, error);
          throw error;
        }
      },
    };
  }
}
