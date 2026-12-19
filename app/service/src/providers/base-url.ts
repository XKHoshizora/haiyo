import type { Protocol } from "../config.ts";
import { normaliseBaseUrl } from "./guard.ts";

/**
 * What a provider's typed address is stored as (README "Model providers", `baseUrl`). The web form shows the same rule
 * as a live preview (app/web/src/pages/Providers.jsx `storedBaseUrl`); the two test files share one table of cases.
 *
 * `rootUrl` is the main address of a provider with several interfaces (docs/design/2026-12-04-provider-endpoints.md
 * §2), from which each interface derives its own (providers/interfaces.ts `derivedBaseUrl`).
 */

/** A path segment that names an API version: `v1`, `v2`, `v4`, `v1beta`, `v1beta1`, `v1alpha2`… (the whole segment). */
const VERSION_SEGMENT = /^v\d+(?:[a-z]+\d*)?$/;

/** The version appended to an address that names none, per protocol. */
export const DEFAULT_VERSION: Readonly<Record<Protocol, string>> = {
  openai_chat: "v1",
  openai_responses: "v1",
  anthropic: "v1",
  gemini: "v1beta",
};

/**
 * Whether a segment of `base`'s path names an API version (`https://open.bigmodel.cn/api/paas/v4` does,
 * `https://example.com/openai` does not). False for a text that is no URL.
 */
export function namesVersion(base: string): boolean {
  try {
    return new URL(base).pathname.split("/").some((s) => VERSION_SEGMENT.test(s));
  } catch {
    return false;
  }
}

/**
 * The base URL stored for what the owner typed, or null when it may not be one. Trimmed; checked and normalised as
 * `normaliseBaseUrl` does (https, no credentials, a plain host, a sane port; host lower-cased, default port, query,
 * fragment and trailing `/` dropped). Then: typed with a trailing `#`, the address is used as typed (the `#` taken
 * off, nothing added); else, unless a segment of its path already names a version (`/v\d+([a-z]+\d*)?`), the protocol's
 * version is appended (`/v1`; `/v1beta` for Gemini). Whether an address may be one does not depend on the protocol.
 */
export function providerBaseUrl(protocol: Protocol, typed: string, allowInsecureLocal = false): string | null {
  const raw = typed.trim();
  const asTyped = raw.endsWith("#");
  const base = normaliseBaseUrl(asTyped ? raw.slice(0, -1) : raw, allowInsecureLocal);
  if (base === null || asTyped) return base;
  return namesVersion(base) ? base : `${base}/${DEFAULT_VERSION[protocol]}`;
}

/** A provider's main address as stored: the URL, and whether it is used as typed (`providers.base_as_typed`). */
export interface RootAddress {
  url: string;
  asTyped: boolean;
}

/**
 * The main address stored for what the owner typed — one address for all of a provider's interfaces, from which each
 * derives its own (providers/interfaces.ts `derivedBaseUrl`) — or null when it may not be one. Checked and normalised
 * as `providerBaseUrl` does; typed with a trailing `#`, it is kept as typed (`asTyped`); else one trailing `/v1` or
 * `/v1beta` is taken off, whatever the path before it — and only that: a `/` before it stays (`…/team//v1` →
 * `…/team/`), so that every interface derives the path that was typed (`…/team//v1`, Gemini `…/team//v1beta`). Whether
 * an address may be one does not depend on the protocol.
 */
export function rootUrl(typed: string, allowInsecureLocal = false): RootAddress | null {
  const raw = typed.trim();
  const asTyped = raw.endsWith("#");
  const base = normaliseBaseUrl(asTyped ? raw.slice(0, -1) : raw, allowInsecureLocal);
  if (base === null) return null;
  if (asTyped) return { url: base, asTyped: true };
  const url = new URL(base);
  return { url: `${url.origin}${url.pathname.replace(/\/+$/, "").replace(/\/v1(?:beta)?$/, "")}`, asTyped: false };
}

/** The origin of an http(s) address as the URL parser writes it; null for anything else. */
export function originOf(address: string): string | null {
  try {
    const url = new URL(address);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

/** An address as compared: origin and path without trailing slashes; the text itself when it is no URL. */
export function addressKey(address: string): string {
  try {
    const url = new URL(address);
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return address;
  }
}
