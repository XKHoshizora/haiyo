import { z } from "zod";
import catalogFile from "./model-catalog.json" with { type: "json" };
import providerFile from "./provider-catalog.json" with { type: "json" };
import suffixFile from "./listing-suffixes.json" with { type: "json" };
import { hostSuffixSchema, hostUnderSuffix } from "./host-suffix.ts";
import { guardCatalog, guardProviders } from "./catalog-reduction.ts";
import { catalogEntry, indexHints } from "./hint-index.ts";

/**
 * The catalogue's providers by the host their API answers at (provider-catalog.json, written with model-catalog.json by
 * `npm run catalog:update`; refreshed in memory by catalog-refresh.ts): what `POST /api/providers/:id/models/list` offers when the
 * provider's own address has no model list (README "Model providers"). `listing-suffixes.json` (hand-kept; the generated
 * snapshot is never edited) adds hosts by suffix for providers that give each workspace its own subdomain.
 */

const catalogProvider = z.strictObject({
  id: z.string().min(1),
  hosts: z.array(z.string().min(1)).min(1),
  models: z.array(z.string().min(1)).min(1),
});

/**
 * Host suffix → the catalogue host whose models it shares (`likeHost` must be a host of the snapshot). A suffix has at
 * least `MIN_SUFFIX_LABELS` labels, so no rule can cover a public suffix or a whole company's domain.
 */
const SUFFIX_RULES = z
  .array(
    z.strictObject({
      hostSuffix: hostSuffixSchema,
      likeHost: z.string().min(1),
    }),
  )
  .parse(suffixFile);

/** Check even the hand-kept suffix targets before spending a trie node on a pair we would have to discard. */
function checked(models: unknown, providers: unknown) {
  const entries = z.array(catalogEntry).parse(models);
  const sources = z.array(catalogProvider).parse(providers);
  for (const rule of SUFFIX_RULES) {
    if (!sources.some((p) => p.hosts.some((host) => host.toLowerCase() === rule.likeHost))) throw new Error("a listing suffix has no catalogue host");
  }
  return { models: entries, providers: sources };
}

/**
 * A listing needs both halves: the host supplies the ids and each id is looked up in the hints. Prepare everything
 * before publishing either. One assignment changes what all the readers in this process see, and a failed update
 * cannot leave a partly rebuilt trie or an old host with new hints.
 */
function snapshot(pair: ReturnType<typeof checked>) {
  // Several providers can share a host. Preserve the first occurrence of each id in snapshot order.
  const byHost = new Map<string, Set<string>>();
  for (const provider of pair.providers) {
    for (const host of provider.hosts) {
      const ids = byHost.get(host.toLowerCase()) ?? new Set<string>();
      for (const id of provider.models) ids.add(id);
      byHost.set(host.toLowerCase(), ids);
    }
  }
  // Count each chat model that gives a window once. Use the first size at which at least a quarter are
  // covered, rounded down to a thousand. An update without a usable quartile cannot replace the last
  // good snapshot: an unknown model needs its fallback just as a known one needs the index.
  const windows = pair.models.flatMap((m) => m.chat && m.contextTokens !== undefined ? [m.contextTokens] : []).sort((a, b) => a - b);
  const lower = windows[Math.ceil(windows.length / 4) - 1];
  if (lower === undefined || lower < 1000) throw new Error("no usable chat window in the catalogue");
  return { ...pair, hints: indexHints(pair.models), byHost, defaultContextTokens: Math.floor(lower / 1000) * 1000 };
}

let current = snapshot(checked(catalogFile, providerFile));
export const catalogue = () => current;

/** Compare with the last good pair, including any additions since boot. The same guards protect the daily update. */
export function replaceCatalogue(models: unknown, providers: unknown): void {
  const next = checked(models, providers);
  guardCatalog(current.models, next.models);
  guardProviders(current.providers, next.providers);
  current = snapshot(next);
}

/**
 * The model ids the catalogue lists for the providers whose API is at `baseUrl`'s host — the exact host name, port and
 * path aside (`https://api.deepseek.com/v1` is `api.deepseek.com`) — else, for a host under a suffix of
 * `listing-suffixes.json` (a workspace subdomain), those of the host the rule names; or null when it knows none there.
 * An exact host always wins over a suffix.
 */
export function catalogueModels(baseUrl: string): string[] | null {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  const { byHost } = current;
  const exact = byHost.get(host);
  if (exact) return [...exact];
  const rule = SUFFIX_RULES.find((r) => hostUnderSuffix(host, r.hostSuffix));
  return rule ? [...byHost.get(rule.likeHost)!] : null;
}
