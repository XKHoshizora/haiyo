import { createHash } from "node:crypto";
import type { Config, SiteModel } from "../config.ts";
import { siteKey, siteModelSlot, type WithSiteKeys } from "../site-keys.ts";
import { FailureStreaks } from "../streaks.ts";
import { InputTooLong, ModelError, passingFailure, RecordingRefused, type ModelCall, type ModelGateway } from "./gateway.ts";

type Failure = { stamp: string; since: number; until: number; reason: string };
const stamp = (m: Pick<ModelCall, "model" | "protocol" | "baseUrl">, key: string | null) =>
  createHash("sha256").update(JSON.stringify([m.model, m.protocol, m.baseUrl, key])).digest("hex");

/** The call ran past its time (memory's and the look's deadline): unlike a call we stopped. With nothing come, the vendor did not answer. */
const outOfTime = (call: ModelCall) => call.signal.aborted && (call.signal.reason as { name?: string } | undefined)?.name === "TimeoutError";

/** One app's last failure per physical model. A single ordinary failure has no rest yet (until = 0). */
export class SiteRest {
  private readonly failures = new Map<string, Failure>();
  /**
   * The calls in a row that a vendor refused for the site's key or its account, by the key's slot: every model called with one key is
   * refused with it. (A 403 says nothing here: it can be about one request's words or place, not the key.) Kept beside the rests as a
   * stand-in's answers hide them: nobody's reply fails (admin/alerts.ts `mailModelAlerts`).
   */
  readonly refusals = new FailureStreaks<string, "provider_rejected" | "provider_unpaid">();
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
    if ((call.signal.aborted && !outOfTime(call)) || error instanceof InputTooLong || error instanceof RecordingRefused) return;
    const id = call.upstreamId!.slice("site:".length);
    const m = this.#config.siteModels.find(entry => entry.id === id);
    if (!m) return;
    const slot = siteModelSlot(m);
    if (!error && !this.failures.has(id) && !this.refusals.get(slot)) return;
    const route = stamp(call, call.apiKey);
    // A slow call on a previous route cannot put a new key to sleep or clear its failure.
    if (route !== this.current(m)) return;
    if (!error) {
      this.failures.delete(id);
      this.refusals.saw(slot, null);
      return;
    }
    // The model is well: it is one message, or one answer, that its vendor refused, whatever status says so.
    if (error.code === "content_refused" || error.code === "answer_refused") return;
    const now = this.now();
    if (error.code === "provider_unpaid" || (error.code === "provider_rejected" && error.upstreamStatus !== 403)) this.refusals.saw(slot, error.code, now);
    const previous = this.resting(m);
    let duration: number;
    // An account without money (some vendors say it with a 429) is not back in a minute.
    if (error.code === "provider_unpaid") duration = 600000;
    else if (error.upstreamStatus === 429) {
      const hint = error.retryAfter;
      const ms = !hint ? 60000 : "seconds" in hint ? hint.seconds * 1000 : hint.until - now;
      duration = Math.min(600000, Math.max(10000, ms));
    // (A 403 takes two, as any passing failure.)
    } else if ((error.code === "provider_rejected" && error.upstreamStatus !== 403) || error.code === "model_refused") duration = 600000;
    else if (error.code === "provider_rejected" || passingFailure(error.code, error.upstreamStatus)) duration = this.failures.has(id) ? 120000 : 0;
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
        let began = false;
        try {
          for await (const event of gateway.stream(call, opening)) {
            began = true;
            if (event.type === "finish") end(call);
            yield event;
          }
        } catch (error) {
          if (error instanceof ModelError) end(call, error);
          else if (!began && outOfTime(call)) end(call, new ModelError("provider_unavailable"));
          throw error;
        }
      },
    };
  }
}
