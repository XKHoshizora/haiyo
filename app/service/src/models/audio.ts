import { isOpenAIModel, modelHints } from "../providers/hints.ts";
import type { ModelCall } from "./gateway.ts";

type Route = Pick<ModelCall, "model" | "protocol" | "upstreamId" | "baseUrl">;
/** `read_failed`: the recording went with a request that failed for another reason, and is not sent again (models/gateway.ts). */
export type AudioOmission = "no_audio" | "audio_format" | "audio_size" | "audio_length" | "read_failed";

/**
 * Release checks (design 2026-12-15, revised §1 and §3). A wire test can prove what we sent, never
 * that Responses heard it, nor what a paid site's tariff should charge. Open each here only after its
 * acceptance run. An owner's provider has no site tariff.
 */
export const AUDIO_ACCEPTANCE = { responses: true, paidSite: false };

/** The lists and the reply must see the same refusal. Keep just the route, never a key or a call, in this process for an
 * hour (as gateway.ts `ROUTE_MEMORY_MS`): learned from an answer that came without the recording, never written anywhere.
 * A model next to this one at the same address may still hear perfectly. */
const refusals = new Map<string, number>();
const key = (r: Route) => JSON.stringify([r.upstreamId, r.baseUrl, r.protocol, r.model]);

export function refusedAudio(route: Route): void {
  if (!route.upstreamId) return;
  const id = key(route);
  refusals.delete(id);
  refusals.set(id, Date.now() + 60 * 60 * 1000);
  if (refusals.size > 1000) refusals.delete(refusals.keys().next().value!);
}

/** The only answer a mark or a reply may use. In particular an operator's display id says nothing
 * about the modalities of the upstream, even when that id happens to be in the catalogue. */
export function takesAudio(route: Route, paidSite = false): boolean {
  if (route.protocol === "anthropic") return false;
  // A relay may offer Responses for many makers. The listening check covered only OpenAI's
  // models there. Use the upstream catalogue entry for both kinds of provider and leave every
  // other maker's recordings on that interface as file names, even on a free site model.
  if (route.protocol === "openai_responses" && (!AUDIO_ACCEPTANCE.responses || !isOpenAIModel(route.model))) return false;
  if (paidSite && !AUDIO_ACCEPTANCE.paidSite) return false;
  return modelHints(route.model).audioIn === true && (refusals.get(key(route)) ?? 0) <= Date.now();
}
