import type { Protocol } from "../config.ts";
import { effectiveBaseUrl, ENDPOINT_ORDER, type ProviderInterfaces } from "./interfaces.ts";
import { readAll, readGroups, snapshotOf, type ReadOutcome } from "./listing-reads.ts";
import { ProviderCallError, type DetectOptions, type DetectTarget, type Detected, type ProviderProbe } from "./probe.ts";

/**
 * Detection and listing as functions (docs/design/2026-12-16-admin-models-and-services.md §6): what `POST /api/providers/detect` and
 * `…/models/list` do with a key and addresses, moved out of providers/routes.ts as it was, so that the site's own connections
 * (src/site-trials.ts) find a vendor's interface and read its models by the same rules. Nothing here names an owner or stores.
 */

/** How many entries of a provider's model list a refresh or a listing looks at (a refresh's `listed` holds at most these). */
export const MAX_LISTED_NAMES = 1_000;

/** Each interface's effective address on a provider, in `ENDPOINT_ORDER`. */
export const effectiveEndpoints = (p: ProviderInterfaces): Array<{ protocol: Protocol; baseUrl: string }> =>
  ENDPOINT_ORDER.flatMap((protocol) => {
    const row = p.endpoints.find((e) => e.protocol === protocol);
    return row === undefined ? [] : [{ protocol, baseUrl: effectiveBaseUrl(p.baseUrl, p.baseAsTyped, protocol, row.baseUrl) }];
  });

/** Detection through the probe (design §4); a probe without it (a test's stub) detects nothing and sends nothing. */
export const detectWith = async (probe: Pick<ProviderProbe, "detect">, t: DetectTarget, options?: DetectOptions): Promise<Detected[]> =>
  probe.detect ? probe.detect(t, options) : ENDPOINT_ORDER.map((protocol) => ({ protocol, result: "not_detected" as const }));

/** Every address's list of a provider about to be called (`listing-reads.ts`), each failure told to `onFailure`. */
export async function readEveryList(
  probe: ProviderProbe,
  target: { apiKey: string; keyOrigins: string[]; interfaces: ProviderInterfaces },
  o: { discover: boolean; noListIsEmpty?: boolean; onFailure?: (protocol: Protocol, failure: ProviderCallError) => void },
) {
  const outcomes = await readAll(probe, { apiKey: target.apiKey, keyOrigins: target.keyOrigins }, readGroups(effectiveEndpoints(target.interfaces)), {
    discover: o.discover,
    limit: MAX_LISTED_NAMES,
    noListIsEmpty: o.noListIsEmpty ?? false,
  });
  for (const out of outcomes) if (out.failure !== undefined) o.onFailure?.(out.failedAs!, out.failure);
  return { outcomes, snapshot: snapshotOf(outcomes, MAX_LISTED_NAMES) };
}

/** The failure to answer when no address gave anything: the first address's (in `ENDPOINT_ORDER`). */
export const firstFailure = (outcomes: readonly ReadOutcome[]): ProviderCallError => outcomes.find((o) => o.failure !== undefined)?.failure ?? new ProviderCallError("provider_unavailable");
