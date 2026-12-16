import { readFileSync } from "node:fs";
import { z } from "zod";
import { PROTOCOLS, type Protocol } from "./config.ts";
import { providerBaseUrl } from "./providers/base-url.ts";

/**
 * The vendors 供应商 offers as tiles (docs/design/2026-12-16-admin-models-and-services.md §3 "Wrong address": vendors come with their
 * official address; only 其他地址 is typed): app/shared/official-endpoints.json — the addresses each vendor states on its own
 * documentation page, the file the people's provider form suggests from too —, read once at start (the image copies app/shared beside
 * the service: app/deploy/Dockerfile).
 *
 * A vendor is called through ONE interface: Anthropic's own for Anthropic, Gemini's for Google, else the OpenAI-style chat when the vendor
 * has it. A key goes only to the host the operator sees (the review's ruling 2): a vendor with regions on other hosts is one tile per
 * region (MiniMax 国际, MiniMax 中国), and connecting tries that tile's one address, never another region's.
 */

const endpoint = z.object({ base: z.url(), source: z.url() });
const file = z.object({
  vendors: z.array(
    z.object({
      vendor: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
      names: z.array(z.string().min(1)).min(1),
      regions: z.array(z.object({ region: z.string(), endpoints: z.partialRecord(z.enum(PROTOCOLS), endpoint) })).min(1),
    }),
  ),
});

/** A tile of 供应商: one vendor at one host. */
export interface SiteVendor {
  /** The tile's id: the vendor's, with its region when it has several (`minimax_global`, `minimax_cn`). */
  id: string;
  /** The vendor's own id (what a key's prefix is checked against: `KEY_PREFIXES`). */
  vendor: string;
  /** Its name, as its own documentation writes it, with the region when it has several. */
  name: string;
  /** A Chinese name it is known by, when the file gives one. */
  sub: string | null;
  protocol: Protocol;
  /** Its official address for that interface, as the gateway is given it (stored form). */
  base: string;
}

/** The id of 其他地址: an address typed by the operator (a relay, a machine of their own). */
export const OTHER_VENDOR = "other";

/**
 * Prefixes a vendor's keys are known to start with: a key with one of them is that vendor's, refused for any other (其他地址 included —
 * After review: no exemption), in the browser and again here (src/site-trials.ts). Only prefixes that no other vendor's keys share;
 * `sk-` alone says nothing (many vendors and relays use it).
 */
export const KEY_PREFIXES: ReadonlyArray<{ prefix: string; vendor: string }> = [
  { prefix: "sk-ant-", vendor: "anthropic" },
  { prefix: "sk-or-", vendor: "openrouter" },
  { prefix: "AIza", vendor: "google_gemini" },
  { prefix: "xai-", vendor: "xai" },
  { prefix: "gsk_", vendor: "groq" },
];

/** The vendor a key's known prefix says it is of, or null. */
export const keyVendor = (key: string): string | null => KEY_PREFIXES.find((p) => key.startsWith(p.prefix))?.vendor ?? null;

const CJK = /\p{Script=Han}/u;
/** The interface a vendor's models are called through (see the head). */
const PREFERRED: Readonly<Record<string, Protocol>> = { anthropic: "anthropic", google_gemini: "gemini" };
/** How a region is named on its tile. */
const REGION_NAMES: Readonly<Record<string, string>> = { global: "国际", intl: "国际", cn: "中国", us: "美国", hk: "香港", "ap-southeast": "东南亚", "eu-west": "欧洲" };

/**
 * The tiles of `raw` (the file's JSON): each vendor's interface and, per distinct host of it, one tile with the first official address
 * there (none with a placeholder in it) — international regions first.
 */
export function vendorsOf(raw: unknown): SiteVendor[] {
  const parsed = file.parse(raw);
  const out: SiteVendor[] = [];
  for (const v of parsed.vendors) {
    const offered = PROTOCOLS.filter((p) => v.regions.some((r) => r.endpoints[p] !== undefined));
    const protocol = PREFERRED[v.vendor] ?? (offered.includes("openai_chat") ? "openai_chat" : offered[0]);
    if (protocol === undefined) continue;
    const regions = [...v.regions].sort((a, b) => Number(a.region === "cn") - Number(b.region === "cn"));
    const byHost: Array<{ region: string; base: string }> = [];
    for (const r of regions) {
      const base = r.endpoints[protocol]?.base;
      const stored = base === undefined || base.includes("{") ? null : providerBaseUrl(protocol, base);
      if (stored !== null && !byHost.some((h) => new URL(h.base).host === new URL(stored).host)) byHost.push({ region: r.region, base: stored });
    }
    const sub = v.names.find((n) => CJK.test(n)) ?? null;
    for (const h of byHost) {
      const several = byHost.length > 1;
      out.push({
        id: several ? `${v.vendor}_${h.region.replace(/[^a-z0-9]+/g, "_")}`.slice(0, 40) : v.vendor,
        vendor: v.vendor,
        name: several ? `${v.names[0]!} ${REGION_NAMES[h.region] ?? h.region}` : v.names[0]!,
        sub,
        protocol,
        base: h.base,
      });
    }
  }
  return out;
}

/** The tiles of app/shared/official-endpoints.json, read once. */
let loaded: SiteVendor[] | null = null;
export function siteVendors(): SiteVendor[] {
  loaded ??= vendorsOf(JSON.parse(readFileSync(new URL("../../shared/official-endpoints.json", import.meta.url), "utf8")));
  return loaded;
}

/** The tile `id`, or undefined. */
export const siteVendor = (id: string): SiteVendor | undefined => siteVendors().find((v) => v.id === id);

/** The vendor an address belongs to, by its host (a tile's), else 其他地址's id: what a route moved in is checked as (ruling 9). */
export function vendorOfHost(baseUrl: string): string {
  const host = new URL(baseUrl).host;
  return siteVendors().find((v) => new URL(v.base).host === host)?.vendor ?? OTHER_VENDOR;
}

/** A vendor's name, for a refusal that names whose key it is. */
export const vendorName = (vendor: string): string => siteVendors().find((v) => v.vendor === vendor)?.name.replace(/ (国际|中国|美国|香港|东南亚|欧洲)$/, "") ?? vendor;
