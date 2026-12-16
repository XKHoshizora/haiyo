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
 * has it. A key is often bound to a region (a key of a vendor's China site is refused at its international address): every region's
 * address is a candidate, the international ones first, and connecting tries them in that order until the key is taken — no region to
 * pick (src/site-trials.ts).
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

/** A vendor as 供应商 offers it. */
export interface SiteVendor {
  id: string;
  /** Its name, as its own documentation writes it. */
  name: string;
  /** A Chinese name it is known by, when the file gives one. */
  sub: string | null;
  protocol: Protocol;
  /** Its official addresses for that interface, as the gateway is given them (stored form), international regions first. */
  bases: string[];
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

/** The vendors of `raw` (the file's JSON) as tiles: each with its interface and official addresses (none with a placeholder in it). */
export function vendorsOf(raw: unknown): SiteVendor[] {
  const parsed = file.parse(raw);
  const out: SiteVendor[] = [];
  for (const v of parsed.vendors) {
    const offered = PROTOCOLS.filter((p) => v.regions.some((r) => r.endpoints[p] !== undefined));
    const protocol = PREFERRED[v.vendor] ?? (offered.includes("openai_chat") ? "openai_chat" : offered[0]);
    if (protocol === undefined) continue;
    const regions = [...v.regions].sort((a, b) => Number(a.region === "cn") - Number(b.region === "cn"));
    const bases: string[] = [];
    for (const r of regions) {
      const base = r.endpoints[protocol]?.base;
      const stored = base === undefined || base.includes("{") ? null : providerBaseUrl(protocol, base);
      if (stored !== null && !bases.includes(stored)) bases.push(stored);
    }
    if (bases.length === 0) continue;
    out.push({ id: v.vendor, name: v.names[0]!, sub: v.names.find((n) => CJK.test(n)) ?? null, protocol, bases });
  }
  return out;
}

/** The tiles of app/shared/official-endpoints.json, read once. */
let loaded: SiteVendor[] | null = null;
export function siteVendors(): SiteVendor[] {
  loaded ??= vendorsOf(JSON.parse(readFileSync(new URL("../../shared/official-endpoints.json", import.meta.url), "utf8")));
  return loaded;
}

/** The vendor `id`, or undefined. */
export const siteVendor = (id: string): SiteVendor | undefined => siteVendors().find((v) => v.id === id);
