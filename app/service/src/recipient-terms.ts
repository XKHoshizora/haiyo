import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { z } from "zod";
import { modelLab } from "./providers/hints.ts";

const policy = z.strictObject({
  company: z.string().min(1),
  country: z.string().min(1).nullable(),
  trainsOnApiContent: z.enum(["yes", "no", "optOut", "unknown"]),
  mayServeOthers: z.enum(["yes", "no", "unknown"]),
  sources: z.array(z.url({ protocol: /^https$/ })),
});
// Some vendors have distinct operators and terms for their regional products. A source from
// one of them is not evidence of another's policy. Only hosts in the address book can match.
const termsSchema = policy.extend({
  sources: policy.shape.sources.min(1),
  checked: z.iso.date(),
  regional: z.array(policy.extend({ hosts: z.array(z.string().min(1)).min(1) })).optional(),
});
export const vendorTerms = z.record(z.string(), termsSchema).parse(JSON.parse(readFileSync(new URL("../../shared/vendor-terms.json", import.meta.url), "utf8")));
export type Terms = z.infer<typeof policy>;
const unknown = (company: string): Terms => ({ company, country: null, trainsOnApiContent: "unknown", mayServeOthers: "unknown", sources: [] });

// The catalogue uses lab ids, whereas the address book names API products. Only the catalogue can
// identify the maker behind a relay. A route's label, deployment id or vendor prefix cannot.
const labs = new Map(Object.entries({
  google: "google_gemini", zhipuai: "zhipu_zai", moonshotai: "moonshot_kimi",
  alibaba: "alibaba_dashscope", "bytedance-seed": "volcengine_ark",
}));

// Match the address book's regional hosts too. This is for disclosure only and never authorizes
// sending a key. A workspace placeholder stands for exactly one label.
const addresses: { vendors: { vendor: string; hosts: string[]; names: string[] }[] } =
  JSON.parse(readFileSync(new URL("../../shared/official-endpoints.json", import.meta.url), "utf8"));
const hosts = new Map<string, string>();
for (const { vendor, hosts: names } of addresses.vendors) {
  for (const name of names) hosts.set(name.replace("{WorkspaceId}", "*"), vendor);
}

/** Names that are nobody's company: a private network's, and the shared ones a hosting service lends. */
const NO_COMPANY = /\.(internal|local|lan|home|arpa|localhost|ts\.net|workers\.dev|pages\.dev|vercel\.app|netlify\.app|onrender\.com|railway\.app|fly\.dev|herokuapp\.com|github\.io|ngrok\.(app|io)|ngrok-free\.app|trycloudflare\.com|azurewebsites\.net|run\.app|hf\.space)$/;
/** A recipient whose address gives no name, on the public notice (which leaves nobody out). Where a model is chosen nothing is said instead (`namesOf`). */
const NAMELESS = "其他服务商";
/** A relay by its site's name: `api.example.com` is example.com. Never a literal IP or a single hostname. */
function relayName(host: string): string {
  const parts = host.split(".");
  if (NO_COMPANY.test(host) || isIP(host) || !/^[a-z0-9.-]+$/.test(host) || parts.length < 2 || parts.some((p) => !p)) return NAMELESS;
  // (example.co.jp, example.com.cn: the country's second level is nobody's name.)
  const kept = /^(com|net|org|co|or|ne|ac|gov|edu)$/.test(parts.at(-2)!) && parts.at(-1)!.length === 2 ? 3 : 2;
  return parts.slice(-kept).join(".");
}

/** Relays whose operator has told the site's owner in person (2026-12-18): neither kept nor used for training. */
const relays: Record<string, Pick<Terms, "trainsOnApiContent" | "mayServeOthers">> = {
  "canalapi.com": { trainsOnApiContent: "no", mayServeOthers: "yes" },
};

function vendorAt(host: string) {
  return hosts.get(host) ?? hosts.get(host.replace(/^[^.]+\./, "*."));
}

export function hostTerms(baseUrl: string): Terms {
  const host = new URL(baseUrl).hostname.replace(/\.$/, "");
  const vendor = vendorAt(host);
  const entry = vendor && vendorTerms[vendor];
  if (!entry) {
    const name = relayName(host);
    return { ...unknown(name), ...(Object.hasOwn(relays, name) ? relays[name] : undefined) };
  }
  return entry.regional?.find((r) => r.hosts.includes(host)) ?? entry;
}

/**
 * The same names, in the same order, for the notice, picker and decision about a new offer. A relay passes the words on to the model's
 * maker; a vendor of the address book answers from its own machines (an open model at SiliconFlow or Groq never reaches its maker),
 * except OpenRouter, which is a relay itself.
 */
export function modelRecipients(baseUrl: string, model: string): Terms[] {
  const via = hostTerms(baseUrl);
  const at = vendorAt(new URL(baseUrl).hostname.replace(/\.$/, ""));
  if (at !== undefined && at !== "openrouter") return [via];
  const lab = modelLab(model);
  if (!lab || !/^[a-z0-9_-]+$/i.test(lab)) return [via];
  const id = labs.get(lab) ?? lab;
  const maker = Object.hasOwn(vendorTerms, id) ? vendorTerms[id]! : unknown(lab);
  return maker.company === via.company ? [via] : [via, maker];
}

/** These recipients as one line for a person choosing a model; undefined when one of them has no name: never half of who reads the words. */
export const namesOf = (recipients: Terms[]): string | undefined =>
  recipients.some((v) => v.company === NAMELESS) ? undefined : recipients.map((v) => v.company).join("、");

/** Whether a model may do Haiyo's own jobs, which nobody chooses for themselves: never where the words may train a model. */
export const mayDoJobs = (m: { baseUrl: string; model: string }): boolean =>
  modelRecipients(m.baseUrl, m.model).every((v) => v.trainsOnApiContent !== "yes" && v.mayServeOthers !== "no");

/** Some picture engines have no catalogue entry. Match only a known vendor name, never print a configured string. */
export function pictureVendor(name: string): Terms | undefined {
  const vendor = addresses.vendors.find((v) => v.names.includes(name) || vendorTerms[v.vendor]?.company === name);
  return vendor && vendorTerms[vendor.vendor];
}
