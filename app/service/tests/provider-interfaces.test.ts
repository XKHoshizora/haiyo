import { describe, expect, it } from "vitest";
import { PROTOCOLS, type Protocol } from "../src/config.ts";
import { providerBaseUrl } from "../src/providers/base-url.ts";
import {
  declarationsOf,
  derivedBaseUrl,
  effectiveBaseUrl,
  ENDPOINT_ORDER,
  familyOf,
  isProtocol,
  keyMaySend,
  legacyMainAddress,
  mapEndpointTypes,
  modelRoute,
  protocolSet,
  shownMainAddress,
  type ModelSource,
  type ProviderInterfaces,
} from "../src/providers/interfaces.ts";
import { rootUrl } from "../src/providers/base-url.ts";

/**
 * The pure rules of one provider with several interfaces (docs/design/2026-12-04-provider-endpoints.md §2, §3):
 * what a typed main address is stored as and what each interface derives from it, the main address an old row gets
 * so that it keeps its URL through the migration, which interface a model is called through, and where a saved key
 * may be sent. No database and no network: nothing here is a route's.
 */

/** A provider whose interfaces all follow the main address, which is used as typed. */
const follows = (baseUrl: string, ...protocols: Protocol[]): ProviderInterfaces => ({ baseUrl, baseAsTyped: true, endpoints: protocols.map((protocol) => ({ protocol, baseUrl: null })) });
/** A provider with the given overrides (null: the interface follows the main address). */
const withOverrides = (baseUrl: string, baseAsTyped: boolean, ...endpoints: Array<[Protocol, string | null]>): ProviderInterfaces => ({
  baseUrl,
  baseAsTyped,
  endpoints: endpoints.map(([protocol, url]) => ({ protocol, baseUrl: url })),
});
/** A source of a listing in the interface's own form. */
const listed = (address: string, declared: Protocol[] = [], ownedBy?: string): ModelSource => ({ address, kind: "list", declared, ...(ownedBy === undefined ? {} : { ownedBy }) });

describe("the interfaces", () => {
  it("ENDPOINT_ORDER is every protocol there is, once", () => {
    expect(ENDPOINT_ORDER).toEqual(["openai_chat", "openai_responses", "anthropic", "gemini"]);
    expect([...ENDPOINT_ORDER].sort()).toEqual([...PROTOCOLS].sort());
  });

  it("isProtocol: the four names, and nothing else", () => {
    for (const protocol of PROTOCOLS) expect(isProtocol(protocol)).toBe(true);
    for (const other of ["openai", "openai-response", "claude", "", "OPENAI_CHAT", null, undefined, 1, {}]) expect(isProtocol(other)).toBe(false);
  });

  it("protocolSet: the interfaces among the values, each once, in ENDPOINT_ORDER; a value that is no list is none", () => {
    expect(protocolSet(["gemini", "anthropic", "gemini", "openai_chat", "anthropic"])).toEqual(["openai_chat", "anthropic", "gemini"]);
    expect(protocolSet([])).toEqual([]);
    expect(protocolSet(["openai", "nonsense", 3, null])).toEqual([]);
    expect(protocolSet("openai_chat")).toEqual([]);
    expect(protocolSet(42)).toEqual([]);
    expect(protocolSet(null)).toEqual([]);
    expect(protocolSet({ openai_chat: true })).toEqual([]);
  });
});

// [typed, the main address stored and whether it is used as typed (null: refused)]
const ROOT_CASES: Array<[string, { url: string; asTyped: boolean } | null]> = [
    ["https://api.deepseek.com", { url: "https://api.deepseek.com", asTyped: false }],
    ["https://api.deepseek.com/", { url: "https://api.deepseek.com", asTyped: false }],
    ["  https://api.deepseek.com/v1/  ", { url: "https://api.deepseek.com", asTyped: false }],
    ["https://generativelanguage.googleapis.com/v1beta", { url: "https://generativelanguage.googleapis.com", asTyped: false }],
    // A path that names another version is kept: what derives from it is itself.
    ["https://open.bigmodel.cn/api/paas/v4", { url: "https://open.bigmodel.cn/api/paas/v4", asTyped: false }],
    ["https://open.bigmodel.cn/api/paas/v4/", { url: "https://open.bigmodel.cn/api/paas/v4", asTyped: false }],
    ["https://example.com/v2", { url: "https://example.com/v2", asTyped: false }],
    ["https://example.com/v1/openai", { url: "https://example.com/v1/openai", asTyped: false }],
    ["https://example.com/v1beta/openai", { url: "https://example.com/v1beta/openai", asTyped: false }],
    ["https://example.com/v1alpha2", { url: "https://example.com/v1alpha2", asTyped: false }],
    ["https://example.com/v1beta1", { url: "https://example.com/v1beta1", asTyped: false }],
    ["https://example.com/v1x2", { url: "https://example.com/v1x2", asTyped: false }],
    ["https://example.com/v1_2", { url: "https://example.com/v1_2", asTyped: false }],
    ["https://example.com/version1", { url: "https://example.com/version1", asTyped: false }],
    ["https://example.com/V1", { url: "https://example.com/V1", asTyped: false }],
    // One trailing /v1 or /v1beta comes off, whatever precedes it, and only one: the last segment, whole and lower case.
    ["https://example.com/v1beta", { url: "https://example.com", asTyped: false }],
    ["https://example.com/openai/v1beta", { url: "https://example.com/openai", asTyped: false }],
    ["https://example.com/v1/v1", { url: "https://example.com/v1", asTyped: false }],
    ["https://example.com/v1beta/openai/v1beta", { url: "https://example.com/v1beta/openai", asTyped: false }],
    ["https://v1", { url: "https://v1", asTyped: false }],
    ["https://v1/v1", { url: "https://v1", asTyped: false }],
    // The `/` before the version stays: each interface derives `/team//v1` (`/team//v1beta`), what was typed.
    ["https://example.com/team//v1", { url: "https://example.com/team/", asTyped: false }],
    ["https://example.com//v1beta/", { url: "https://example.com/", asTyped: false }],
    // Typed with a trailing #, it is kept as typed: nothing removed, nothing added later.
    ["https://api.longcat.chat/openai#", { url: "https://api.longcat.chat/openai", asTyped: true }],
    ["https://api.longcat.chat/openai/#", { url: "https://api.longcat.chat/openai", asTyped: true }],
    [" https://proxy.example.com/claude# ", { url: "https://proxy.example.com/claude", asTyped: true }],
    ["https://example.com#", { url: "https://example.com", asTyped: true }],
    ["https://example.com/#", { url: "https://example.com", asTyped: true }],
    ["https://example.com/v1#", { url: "https://example.com/v1", asTyped: true }],
    ["https://example.com/v1beta#", { url: "https://example.com/v1beta", asTyped: true }],
    // As normaliseBaseUrl leaves it: host lower-cased, default port, query, fragment and trailing / dropped.
    ["https://API.Example.com:443/v1/?x=1#frag", { url: "https://api.example.com", asTyped: false }],
    ["https://example.com/openai?x=1", { url: "https://example.com/openai", asTyped: false }],
    ["https://example.com:8443/x", { url: "https://example.com:8443/x", asTyped: false }],
    ["https://203.0.113.9", { url: "https://203.0.113.9", asTyped: false }],
    ["http://api.example.com", null],
    ["https://user:pw@api.example.com", null],
    ["https://@api.example.com/v1", null],
    ["https://exa_mple.com/v1", null],
    ["not a url", null],
    ["#", null],
    ["", null],
  ];

describe("rootUrl: the main address, typed once", () => {
  it("stores each typed address as the table says", () => {
    for (const [typed, stored] of ROOT_CASES) expect([typed, rootUrl(typed)]).toEqual([typed, stored]);
  });

  it("loopback http only for tests", () => {
    expect(rootUrl("http://127.0.0.1:9999")).toBeNull();
    expect(rootUrl("http://127.0.0.1:9999", true)).toEqual({ url: "http://127.0.0.1:9999", asTyped: false });
    expect(rootUrl("http://127.0.0.1:9999/v1#", true)).toEqual({ url: "http://127.0.0.1:9999/v1", asTyped: true });
  });
});

describe("derivedBaseUrl: each interface's address from the main one", () => {
  /** Main addresses whose path names no version: the interface's own version is appended. */
  const NO_VERSION = [
    "https://host.example",
    "https://host.example/openai",
    "https://host.example:8443/x",
    "https://203.0.113.9",
    "https://host.example/V1",
    "https://host.example/v1beta1x",
    "https://host.example/v1_2",
    "https://host.example/version1",
    "https://host.example/v1%31",
  ];
  /** Main addresses a segment of whose path names a version. */
  const VERSIONED = [
    "https://host.example/v1",
    "https://host.example/v1beta",
    "https://host.example/v2",
    "https://host.example/api/paas/v4",
    "https://host.example/v1/openai",
    "https://host.example/v1alpha2",
    "https://host.example/v1beta1",
    "https://host.example/v1x2",
  ];

  it("appends /v1 — /v1beta for Gemini — to a main address that names no version", () => {
    for (const main of NO_VERSION) {
      expect([main, derivedBaseUrl(main, false, "openai_chat")]).toEqual([main, `${main}/v1`]);
      expect([main, derivedBaseUrl(main, false, "openai_responses")]).toEqual([main, `${main}/v1`]);
      expect([main, derivedBaseUrl(main, false, "anthropic")]).toEqual([main, `${main}/v1`]);
      expect([main, derivedBaseUrl(main, false, "gemini")]).toEqual([main, `${main}/v1beta`]);
    }
  });

  it("keeps a main address a segment of whose path names a version, whatever the interface", () => {
    for (const main of VERSIONED) for (const protocol of PROTOCOLS) expect([main, protocol, derivedBaseUrl(main, false, protocol)]).toEqual([main, protocol, main]);
  });

  it("keeps the main address as it is when it was typed so", () => {
    for (const main of [...NO_VERSION, ...VERSIONED]) for (const protocol of PROTOCOLS) expect([main, protocol, derivedBaseUrl(main, true, protocol)]).toEqual([main, protocol, main]);
  });

  it("a text that is no URL names no version", () => {
    expect(derivedBaseUrl("host.example", false, "openai_chat")).toBe("host.example/v1");
  });
});

describe("effectiveBaseUrl: an override, else what the main address derives", () => {
  it("the override is the address; without one (null, absent) the derived address", () => {
    expect(effectiveBaseUrl("https://host.example", false, "openai_chat", "https://other.example/v1")).toBe("https://other.example/v1");
    expect(effectiveBaseUrl("https://host.example", false, "openai_chat", "https://other.example/openai#")).toBe("https://other.example/openai#");
    expect(effectiveBaseUrl("https://host.example", false, "openai_chat", null)).toBe("https://host.example/v1");
    expect(effectiveBaseUrl("https://host.example", false, "openai_chat")).toBe("https://host.example/v1");
    expect(effectiveBaseUrl("https://host.example/api/paas/v4", false, "gemini", null)).toBe("https://host.example/api/paas/v4");
    expect(effectiveBaseUrl("https://host.example", true, "gemini", null)).toBe("https://host.example");
  });

  it("an empty override is an override (§2: override ?? derived): nothing is derived under it, and nothing is sent to it", () => {
    expect(effectiveBaseUrl("https://host.example", false, "openai_chat", "")).toBe("");
    expect(keyMaySend(effectiveBaseUrl("https://host.example", false, "openai_chat", ""), ["https://host.example"])).toBe(false);
  });
});

describe("shownMainAddress: the main address as the form shows it", () => {
  it("is the address itself, or with a trailing # when it is used as typed", () => {
    expect(shownMainAddress("https://host.example", false)).toBe("https://host.example");
    expect(shownMainAddress("https://host.example/openai", false)).toBe("https://host.example/openai");
    expect(shownMainAddress("https://host.example/api/paas/v4", false)).toBe("https://host.example/api/paas/v4");
    expect(shownMainAddress("https://host.example/openai", true)).toBe("https://host.example/openai#");
    expect(shownMainAddress("https://host.example/v1", true)).toBe("https://host.example/v1#");
  });

  it("a main address not used as typed is never shown with #: one rootUrl would change is shown with a /v1 for rootUrl to take off", () => {
    for (const main of ["https://host.example/v1", "https://host.example/v1beta", "https://host.example/v1/v1", "https://host.example/v1/openai/v1", "https://host.example/team//v1", "https://host.example/team/", "https://host.example/"]) {
      expect([main, shownMainAddress(main, false)]).toEqual([main, `${main}/v1`]);
    }
  });

  it("show → save → show is the identity, and an unchanged save keeps asTyped exactly as stored, for every fixture", () => {
    const mains: Array<[string, { url: string; asTyped: boolean }, boolean]> = [];
    for (const [typed, main] of ROOT_CASES) if (main !== null) mains.push([typed, main, false]);
    const paths = ["", "/v1", "/v1beta", "/v2", "/api/paas/v4", "/v1/openai", "/v1/openai/v1", "/openai", "/v1beta/openai/v1beta", "/V1", "/team//v1", "//v1", "//v1beta", "/v1//openai/v1", "/v1/v1", "/team/v1"];
    for (const protocol of PROTOCOLS) {
      for (const path of paths) {
        for (const hash of ["", "#"]) {
          const typed = `https://host.example${path}${hash}`;
          mains.push([typed, rootUrl(typed)!, false]);
          mains.push([`${protocol} ${typed}`, legacyMainAddress(protocol, providerBaseUrl(protocol, typed)!), false]);
          const local = `http://127.0.0.1:9999${path}${hash}`;
          mains.push([local, rootUrl(local, true)!, true]);
          mains.push([`${protocol} ${local}`, legacyMainAddress(protocol, providerBaseUrl(protocol, local, true)!), true]);
        }
      }
    }
    for (const [label, main, local] of mains) {
      const shown = shownMainAddress(main.url, main.asTyped);
      if (!main.asTyped) expect([label, shown.endsWith("#")]).toEqual([label, false]);
      const saved = rootUrl(shown, local);
      expect([label, saved]).toEqual([label, main]);
      expect([label, shownMainAddress(saved!.url, saved!.asTyped)]).toEqual([label, shown]);
    }
  });

  it("typing /v1/v1 stores /v1, and Gemini stays at /v1 when the form is saved again", () => {
    const main = rootUrl("https://host.example/v1/v1")!;
    expect(main).toEqual({ url: "https://host.example/v1", asTyped: false });
    expect(effectiveBaseUrl(main.url, main.asTyped, "gemini", null)).toBe("https://host.example/v1");
    const saved = rootUrl(shownMainAddress(main.url, main.asTyped))!;
    expect(effectiveBaseUrl(saved.url, saved.asTyped, "gemini", null)).toBe("https://host.example/v1");
  });

  it("saved as it stands, what the form shows of such a main address would move the interface", () => {
    // What was found: /v1/v1 → /v1 → (the origin) → /v1beta for Gemini.
    const main = rootUrl("https://host.example/v1/v1")!;
    const again = rootUrl(main.url)!;
    expect([again, effectiveBaseUrl(again.url, again.asTyped, "gemini", null)]).toEqual([{ url: "https://host.example", asTyped: false }, "https://host.example/v1beta"]);
    // …and a migrated /team//v1 → /team/ → /team/v1.
    const old = providerBaseUrl("openai_chat", "https://host.example/team//v1")!;
    const stripped = old.slice(0, -"/v1".length);
    const resaved = rootUrl(stripped)!;
    expect([stripped, effectiveBaseUrl(resaved.url, resaved.asTyped, "openai_chat", null)]).toEqual(["https://host.example/team/", "https://host.example/team/v1"]);
  });

  it("saving what is shown twice keeps every interface's effective address, for every main address rootUrl stores", () => {
    for (const [typed, main] of ROOT_CASES) {
      if (main === null) continue;
      const once = rootUrl(shownMainAddress(main.url, main.asTyped))!;
      const twice = rootUrl(shownMainAddress(once.url, once.asTyped))!;
      for (const protocol of PROTOCOLS) {
        const was = effectiveBaseUrl(main.url, main.asTyped, protocol, null);
        expect([typed, protocol, effectiveBaseUrl(once.url, once.asTyped, protocol, null)]).toEqual([typed, protocol, was]);
        expect([typed, protocol, effectiveBaseUrl(twice.url, twice.asTyped, protocol, null)]).toEqual([typed, protocol, was]);
      }
    }
  });
});

describe("the migration: an old row keeps its interface and its URL, with no override", () => {
  // [protocol, typed, the main address it gets, whether that is used as typed]
  const CASES: Array<[Protocol, string, string, boolean]> = [
    // The old URL ends in its protocol's version: the main address is the URL without it.
    ["openai_chat", "https://api.deepseek.com", "https://api.deepseek.com", false],
    ["openai_chat", "  https://api.deepseek.com/v1/  ", "https://api.deepseek.com", false],
    ["openai_responses", "https://api.openai.com/v1", "https://api.openai.com", false],
    ["anthropic", "https://api.minimax.io/anthropic", "https://api.minimax.io/anthropic", false],
    ["gemini", "https://generativelanguage.googleapis.com", "https://generativelanguage.googleapis.com", false],
    ["gemini", "https://generativelanguage.googleapis.com/v1beta/", "https://generativelanguage.googleapis.com", false],
    // A segment of the path names a version: the main address is the URL, not as typed (§1's second case).
    ["openai_chat", "https://open.bigmodel.cn/api/paas/v4", "https://open.bigmodel.cn/api/paas/v4", false],
    ["anthropic", "https://ark.cn-beijing.volces.com/api/v3/", "https://ark.cn-beijing.volces.com/api/v3", false],
    ["openai_chat", "https://example.com/v1/openai", "https://example.com/v1/openai", false],
    ["gemini", "https://generativelanguage.googleapis.com/v1", "https://generativelanguage.googleapis.com/v1", false],
    ["openai_chat", "https://example.com/v1beta", "https://example.com/v1beta", false],
    // It was typed with #: the main address is the URL, as typed.
    ["openai_chat", "https://api.longcat.chat/openai#", "https://api.longcat.chat/openai", true],
    ["gemini", "https://proxy.example.com/google#", "https://proxy.example.com/google", true],
    ["anthropic", " https://proxy.example.com/claude# ", "https://proxy.example.com/claude", true],
    // §1's first case after a `//`: the URL without its version keeps the `/` before it, so that it derives the old URL.
    ["openai_chat", "https://example.com/team//v1", "https://example.com/team/", false],
    ["gemini", "https://example.com//v1beta", "https://example.com/", false],
    // §1's one exception: an old URL that ends in its protocol's version AND names a version before that. Taking the
    // last segment off would derive another address, so the URL itself is the main address (§1's second case).
    ["openai_chat", "https://example.com/v1/openai/v1", "https://example.com/v1/openai/v1", false],
    ["openai_chat", "https://example.com/v1beta/openai/v1beta", "https://example.com/v1beta/openai/v1beta", false],
    ["gemini", "https://example.com/v1/v1beta", "https://example.com/v1/v1beta", false],
  ];

  it("chooses the main address of the table, and the old URL is what derives from it", () => {
    for (const [protocol, typed, main, asTyped] of CASES) {
      const old = providerBaseUrl(protocol, typed);
      expect([protocol, typed, legacyMainAddress(protocol, old!)]).toEqual([protocol, typed, { url: main, asTyped }]);
      expect([protocol, typed, effectiveBaseUrl(main, asTyped, protocol, null)]).toEqual([protocol, typed, old]);
    }
  });

  it("a URL stored before the version rule (none named, none at the end) is kept as typed", () => {
    for (const protocol of PROTOCOLS) {
      expect(legacyMainAddress(protocol, "https://api.deepseek.com")).toEqual({ url: "https://api.deepseek.com", asTyped: true });
      expect(legacyMainAddress(protocol, "https://example.com/openai")).toEqual({ url: "https://example.com/openai", asTyped: true });
    }
  });

  it("a migrated /team//v1 keeps its URL when the form is saved again", () => {
    const old = providerBaseUrl("openai_chat", "https://example.com/team//v1")!;
    expect(old).toBe("https://example.com/team//v1");
    const main = legacyMainAddress("openai_chat", old);
    const saved = rootUrl(shownMainAddress(main.url, main.asTyped))!;
    expect(effectiveBaseUrl(saved.url, saved.asTyped, "openai_chat", null)).toBe(old);
  });

  it("enabling Gemini on a migrated Chat address derives /v1beta, never /v1 — odd paths and loopback http in test mode too", () => {
    const table: Array<[string, boolean, string]> = [
      ["https://api.deepseek.com", false, "https://api.deepseek.com/v1beta"],
      ["https://api.deepseek.com/v1", false, "https://api.deepseek.com/v1beta"],
      ["https://example.com/team/v1", false, "https://example.com/team/v1beta"],
      ["https://example.com/team//v1", false, "https://example.com/team//v1beta"],
      ["https://example.com//v1", false, "https://example.com//v1beta"],
      ["http://127.0.0.1:9999", true, "http://127.0.0.1:9999/v1beta"],
      ["http://127.0.0.1:9999/v1", true, "http://127.0.0.1:9999/v1beta"],
      ["http://127.0.0.1:9999/team//v1", true, "http://127.0.0.1:9999/team//v1beta"],
    ];
    for (const protocol of ["openai_chat", "openai_responses", "anthropic"] as const) {
      for (const [typed, local, gemini] of table) {
        const old = providerBaseUrl(protocol, typed, local)!;
        const main = legacyMainAddress(protocol, old);
        expect([protocol, typed, effectiveBaseUrl(main.url, main.asTyped, protocol, null)]).toEqual([protocol, typed, old]);
        expect([protocol, typed, effectiveBaseUrl(main.url, main.asTyped, "gemini", null)]).toEqual([protocol, typed, gemini]);
        // …and still after the form is saved unchanged.
        const saved = rootUrl(shownMainAddress(main.url, main.asTyped), local)!;
        expect([protocol, typed, effectiveBaseUrl(saved.url, saved.asTyped, "gemini", null)]).toEqual([protocol, typed, gemini]);
      }
    }
  });

  it("why the exceptions: §1's stripping does not reproduce an old URL that names a version before its last segment", () => {
    const old = providerBaseUrl("openai_chat", "https://example.com/v1/openai/v1")!;
    const stripped = old.slice(0, -"/v1".length);
    // The main address §1's first case prescribes derives another address: the migration's own check would raise.
    expect(effectiveBaseUrl(stripped, false, "openai_chat", null)).toBe("https://example.com/v1/openai");
    expect(effectiveBaseUrl(stripped, false, "openai_chat", null)).not.toBe(old);
    // …so the row is given the URL itself, which is what its one interface derives.
    expect(legacyMainAddress("openai_chat", old)).toEqual({ url: old, asTyped: false });
  });

  it("every URL the old rule can store is reproduced, and two saves of the form keep every effective address", () => {
    const paths = ["", "/v1", "/v1beta", "/v2", "/v4", "/api/paas/v4", "/v1/openai", "/v1/openai/v1", "/openai", "/v1beta/openai/v1beta", "/V1", "/v1_2", "/v1alpha2", "/v1beta1", "/version1", "/v1beta1x", "/team//v1", "//v1", "/v1//openai/v1", "/v1/v1"];
    for (const protocol of PROTOCOLS) {
      for (const path of paths) {
        for (const hash of ["", "#"]) {
          const typed = `https://host.example${path}${hash}`;
          const old = providerBaseUrl(protocol, typed)!;
          const main = legacyMainAddress(protocol, old);
          expect([protocol, typed, effectiveBaseUrl(main.url, main.asTyped, protocol, null)]).toEqual([protocol, typed, old]);
          // What the form shows of the main address, saved twice, derives for every interface what it derived.
          const once = rootUrl(shownMainAddress(main.url, main.asTyped))!;
          const twice = rootUrl(shownMainAddress(once.url, once.asTyped))!;
          for (const other of PROTOCOLS) {
            const was = effectiveBaseUrl(main.url, main.asTyped, other, null);
            expect([protocol, typed, other, effectiveBaseUrl(once.url, once.asTyped, other, null)]).toEqual([protocol, typed, other, was]);
            expect([protocol, typed, other, effectiveBaseUrl(twice.url, twice.asTyped, other, null)]).toEqual([protocol, typed, other, was]);
          }
        }
      }
    }
  });
});

describe("mapEndpointTypes: supported_endpoint_types as interfaces", () => {
  it("maps the four known values, each once, in ENDPOINT_ORDER", () => {
    expect(mapEndpointTypes(["openai"])).toEqual(["openai_chat"]);
    expect(mapEndpointTypes(["openai-response"])).toEqual(["openai_responses"]);
    expect(mapEndpointTypes(["anthropic"])).toEqual(["anthropic"]);
    expect(mapEndpointTypes(["gemini"])).toEqual(["gemini"]);
    expect(mapEndpointTypes(["gemini", "anthropic", "openai-response", "openai"])).toEqual(["openai_chat", "openai_responses", "anthropic", "gemini"]);
    expect(mapEndpointTypes(["openai", "openai", "anthropic", "anthropic"])).toEqual(["openai_chat", "anthropic"]);
  });

  it("only the wire literals count: another case, or spaces around a value, is another value and declares nothing", () => {
    expect(mapEndpointTypes([" OpenAI ", "OPENAI", "Openai", "openai-response ", "ANTHROPIC", "Gemini\n"])).toEqual([]);
    expect(mapEndpointTypes([" openai", "anthropic"])).toEqual(["anthropic"]);
  });

  it("ignores every other value: an empty result is no declaration", () => {
    for (const raw of [[], ["openai-chat", "openai-responses", "claude", "google", "vertex", "", " ", 42, null, undefined, {}, []], "openai", null, undefined, 7, { openai: true }]) {
      expect(mapEndpointTypes(raw)).toEqual([]);
    }
    expect(mapEndpointTypes(["openai", "claude", "openai-response"])).toEqual(["openai_chat", "openai_responses"]);
  });
});

describe("familyOf: the model's family, by owned_by and then by the catalogue", () => {
  it("owned_by names the maker: anthropic and claude; google, gemini, vertex and vertex-ai; any other name is other", () => {
    const table: Array<[string, "anthropic" | "google" | "other"]> = [
      ["anthropic", "anthropic"],
      ["claude", "anthropic"],
      ["google", "google"],
      ["gemini", "google"],
      ["vertex", "google"],
      ["vertex-ai", "google"],
      ["openai", "other"],
      ["deepseek", "other"],
      ["meta", "other"],
      ["zhipuai", "other"],
      ["x", "other"],
    ];
    for (const [ownedBy, family] of table) expect([ownedBy, familyOf([ownedBy], "my-private-model")]).toEqual([ownedBy, family]);
  });

  it("only the wire literals count: GOOGLE, Anthropic or a value with spaces around it is another name, and other", () => {
    for (const ownedBy of ["GOOGLE", "Google", " google ", "ANTHROPIC", "Claude", "Vertex-AI", "  "]) {
      expect([ownedBy, familyOf([ownedBy], "my-private-model")]).toEqual([ownedBy, "other"]);
      // …even where the catalogue knows the name: a Gemini name owned by GOOGLE is other.
      expect([ownedBy, familyOf([ownedBy], "gemini-2.5-pro")]).toEqual([ownedBy, "other"]);
    }
  });

  it("owned_by comes before the name: a Claude name owned by openai is other, a GPT name owned by google is google", () => {
    expect(familyOf(["openai"], "claude-sonnet-5-5")).toBe("other");
    expect(familyOf(["anthropic"], "gpt-6-sol")).toBe("anthropic");
    expect(familyOf(["google"], "gpt-6-sol")).toBe("google");
  });

  it("custom, system, organization-owner, user and nothing are absent: the catalogue's lab decides, and an unknown name has no family", () => {
    for (const ownedBy of ["custom", "system", "organization-owner", "user", "", undefined, null]) {
      expect([ownedBy, familyOf([ownedBy], "claude-sonnet-5-5")]).toEqual([ownedBy, "anthropic"]);
      expect([ownedBy, familyOf([ownedBy], "gemini-2.5-pro")]).toEqual([ownedBy, "google"]);
      expect([ownedBy, familyOf([ownedBy], "gpt-6-sol")]).toEqual([ownedBy, "other"]);
      expect([ownedBy, familyOf([ownedBy], "my-private-model")]).toEqual([ownedBy, undefined]);
    }
  });

  it("several listings: the maker they all name, else the catalogue's", () => {
    expect(familyOf(["google", "vertex", "custom"], "claude-sonnet-5-5")).toBe("google");
    expect(familyOf(["google", "openai"], "claude-sonnet-5-5")).toBe("anthropic");
    expect(familyOf([], "claude-sonnet-5-5")).toBe("anthropic");
  });
});

describe("modelRoute: 1. the owner's choice", () => {
  it("an interface the owner chose is used whenever the provider has it — whatever the model is and whatever it declares", () => {
    const p = follows("https://host.example", "openai_chat", "openai_responses", "anthropic");
    for (const name of ["gpt-6-sol", "claude-sonnet-5-5", "gemini-2.5-pro", "my-private-model"]) {
      expect([name, modelRoute({ name, interface: "openai_responses", interfaceBy: "owner" }, p)]).toEqual([name, { via: "openai_responses", basis: "owner" }]);
      expect([name, modelRoute({ name, interface: "openai_responses", interfaceBy: "owner", sources: [listed("https://host.example", ["openai_chat"], "anthropic")] }, p)]).toEqual([
        name,
        { via: "openai_responses", basis: "owner" },
      ]);
    }
  });

  it("a migration pin on an already expanded provider has expired, while a route kept on expansion survives family and listing changes", () => {
    const kept = { name: "gpt-6-sol", interface: "anthropic" as const, interfaceBy: "kept" as const, sources: [listed("https://host.example/v1", ["openai_chat"])] };
    expect(modelRoute(kept, follows("https://host.example", "anthropic", "openai_chat"))).toEqual({ via: "anthropic", basis: "kept" });
    const gpt = { name: "gpt-6-sol", interface: "anthropic" as const, interfaceBy: "migration" as const };
    expect(modelRoute(gpt, follows("https://host.example", "anthropic"))).toEqual({ via: "anthropic", basis: "owner" });
    // The measured case: Chat is enabled beside Anthropic, and the GPT model goes to Chat (its family's).
    expect(modelRoute(gpt, follows("https://host.example", "anthropic", "openai_chat"))).toEqual({ via: "openai_chat", basis: "family" });
    // …and a Claude model the migration pinned to Chat goes back to Anthropic.
    const claude = { name: "claude-sonnet-5-5", interface: "openai_chat" as const, interfaceBy: "migration" as const };
    expect(modelRoute(claude, follows("https://host.example", "openai_chat"))).toEqual({ via: "openai_chat", basis: "owner" });
    expect(modelRoute(claude, follows("https://host.example", "openai_chat", "anthropic"))).toEqual({ via: "anthropic", basis: "family" });
    // What the listing declared decides, where there is one.
    expect(modelRoute({ ...gpt, sources: [listed("https://host.example", ["anthropic", "openai_chat"])] }, follows("https://host.example", "anthropic", "openai_chat"))).toEqual({
      via: "openai_chat",
      basis: "declared",
    });
    // The pin is still not an owner's choice: it never outlives the interface it names.
    expect(modelRoute(gpt, follows("https://host.example", "openai_chat"))).toEqual({ via: "openai_chat", basis: "family" });
  });

  it("a pinned interface the provider does not have is no choice; an interface without interfaceBy is none either", () => {
    const p = follows("https://host.example", "openai_chat");
    for (const model of [
      { name: "claude-sonnet-5-5", interface: "anthropic" as const, interfaceBy: "owner" as const },
      { name: "claude-sonnet-5-5", interface: "anthropic" as const, interfaceBy: "migration" as const },
      { name: "claude-sonnet-5-5", interface: "anthropic" as const },
      { name: "claude-sonnet-5-5", interface: null, interfaceBy: "owner" as const },
      { name: "claude-sonnet-5-5" },
    ]) {
      expect([model.interface, model.interfaceBy, modelRoute(model, p)]).toEqual([model.interface, model.interfaceBy, { via: "openai_chat", basis: "default" }]);
    }
  });

  it("an unmarked pin, with both the pinned interface and another enabled: automatic routing wins", () => {
    const p = follows("https://host.example", "openai_chat", "anthropic");
    // A Claude model pinned to Chat without interfaceBy goes to Anthropic (its family's) …
    expect(modelRoute({ name: "claude-sonnet-5-5", interface: "openai_chat" }, p)).toEqual({ via: "anthropic", basis: "family" });
    // … a GPT model pinned to Anthropic goes to Chat …
    expect(modelRoute({ name: "gpt-6-sol", interface: "anthropic" }, p)).toEqual({ via: "openai_chat", basis: "family" });
    // … and one that declares Chat goes to Chat, whatever the unmarked pin names.
    expect(modelRoute({ name: "claude-sonnet-5-5", interface: "anthropic", sources: [listed("https://host.example", ["openai_chat"])] }, p)).toEqual({ via: "openai_chat", basis: "declared" });
  });
});

describe("modelRoute: 2. what the model declares", () => {
  const PREFERENCE = {
    anthropic: ["anthropic", "openai_chat", "openai_responses", "gemini"],
    google: ["gemini", "openai_chat", "openai_responses", "anthropic"],
    other: ["openai_chat", "openai_responses", "anthropic", "gemini"],
  } as const;
  const SUBSETS: Protocol[][] = [];
  for (let bits = 1; bits < 1 << ENDPOINT_ORDER.length; bits++) SUBSETS.push(ENDPOINT_ORDER.filter((_, i) => (bits & (1 << i)) !== 0));

  it("the first declared interface the provider has, in the family's preference", () => {
    const p = follows("https://host.example", ...ENDPOINT_ORDER);
    for (const [ownedBy, order] of [
      ["anthropic", PREFERENCE.anthropic],
      ["google", PREFERENCE.google],
      ["openai", PREFERENCE.other],
    ] as const) {
      for (const declared of SUBSETS) {
        const via = order.find((protocol) => declared.includes(protocol));
        expect([ownedBy, declared, modelRoute({ name: "my-private-model", sources: [listed("https://host.example", declared, ownedBy)] }, p)]).toEqual([ownedBy, declared, { via, basis: "declared" }]);
      }
    }
    // A family nobody names is ordered like the others.
    expect(modelRoute({ name: "my-private-model", sources: [listed("https://host.example", ["anthropic", "openai_chat"])] }, p)).toEqual({ via: "openai_chat", basis: "declared" });
  });

  it("declared, but the provider has none of the declared interfaces: unavailable interface_off, with every declaration", () => {
    const p = follows("https://host.example", "openai_chat");
    expect(modelRoute({ name: "my-private-model", sources: [listed("https://other.example", ["openai_responses", "gemini"])] }, p)).toEqual({
      unavailable: "interface_off",
      declared: ["openai_responses", "gemini"],
    });
  });

  it("declared and enabled, but on an address that did not list the model: unavailable address_changed", () => {
    // The provider's Chat moved to another host since the sync.
    const moved = follows("https://new.example", "openai_chat", "anthropic");
    expect(modelRoute({ name: "my-private-model", sources: [listed("https://old.example", ["openai_chat"])] }, moved)).toEqual({ unavailable: "address_changed", declared: ["openai_chat"] });
    // One declaration is enabled on an address that does not list it, another is not enabled at all: it is the address.
    const chatOnly = follows("https://new.example", "openai_chat");
    expect(modelRoute({ name: "my-private-model", sources: [listed("https://old.example", ["openai_chat", "gemini"])] }, chatOnly)).toEqual({
      unavailable: "address_changed",
      declared: ["openai_chat", "gemini"],
    });
  });

  it("a list source counts on the address that listed the model; a sibling source on the origin alone", () => {
    const chatAt = (override: string | null) => withOverrides("https://host.example", false, ["openai_chat", override]);
    // Listed by {base}/models of the Chat address https://host.example/v1.
    const byList = listed("https://host.example/v1", ["openai_chat"]);
    expect(modelRoute({ name: "m", sources: [byList] }, chatAt(null))).toEqual({ via: "openai_chat", basis: "declared" });
    // Another path of the same origin is another address for a list source …
    expect(modelRoute({ name: "m", sources: [byList] }, chatAt("https://host.example/openai"))).toEqual({ unavailable: "address_changed", declared: ["openai_chat"] });
    // … and so is another host for a sibling.
    const bySibling: ModelSource = { address: "https://host.example/api/models", kind: "sibling", declared: ["openai_chat"] };
    expect(modelRoute({ name: "m", sources: [bySibling] }, chatAt(null))).toEqual({ via: "openai_chat", basis: "declared" });
    expect(modelRoute({ name: "m", sources: [bySibling] }, chatAt("https://host.example/openai"))).toEqual({ via: "openai_chat", basis: "declared" });
    expect(modelRoute({ name: "m", sources: [bySibling] }, chatAt("https://other.example/v1"))).toEqual({ unavailable: "address_changed", declared: ["openai_chat"] });
    // The same address as the URL parser writes it: host case and a trailing slash make no difference; a port does.
    expect(modelRoute({ name: "m", sources: [{ ...byList, address: "https://HOST.example:443/v1/" }] }, chatAt(null))).toEqual({ via: "openai_chat", basis: "declared" });
    expect(modelRoute({ name: "m", sources: [{ ...byList, address: "https://host.example:8443/v1" }] }, chatAt(null))).toEqual({ unavailable: "address_changed", declared: ["openai_chat"] });
    expect(modelRoute({ name: "m", sources: [{ ...byList, address: "not a url" }] }, chatAt(null))).toEqual({ unavailable: "address_changed", declared: ["openai_chat"] });
  });

  it("a catalogue source declares nothing; neither does a source that lists no interface", () => {
    const p = follows("https://host.example", "openai_chat", "anthropic");
    // (what a catalogue source holds under `declared` is never read)
    const catalogue = (ownedBy?: string): ModelSource => ({ address: "https://host.example", kind: "catalogue", declared: ["gemini"], ...(ownedBy === undefined ? {} : { ownedBy }) });
    expect(modelRoute({ name: "claude-sonnet-5-5", sources: [catalogue()] }, p)).toEqual({ via: "anthropic", basis: "family" });
    expect(modelRoute({ name: "my-private-model", sources: [catalogue()] }, p)).toEqual({ via: "openai_chat", basis: "default" });
    // …while who it says owns the model still counts: google, and this provider has no Gemini.
    expect(modelRoute({ name: "claude-sonnet-5-5", sources: [catalogue("google")] }, p)).toEqual({ via: "openai_chat", basis: "default" });
    expect(modelRoute({ name: "claude-sonnet-5-5", sources: [{ address: "https://host.example", kind: "list" }] }, p)).toEqual({ via: "anthropic", basis: "family" });
    expect(modelRoute({ name: "claude-sonnet-5-5", sources: [{ address: "https://host.example", kind: "list", declared: [] }] }, p)).toEqual({ via: "anthropic", basis: "family" });
  });

  it("the union over the model's sources; a declaration is usable on the address of its own source", () => {
    const p = withOverrides("https://host.example", false, ["openai_chat", null], ["anthropic", "https://other.example/v1"]);
    // Responses was declared by the list at the old Chat address; Chat by a sibling on the origin Chat is at now.
    const sources = [listed("https://old.example", ["openai_responses"]), { address: "https://host.example/api/models", kind: "sibling", declared: ["openai_chat"] } as ModelSource];
    expect(modelRoute({ name: "m", sources }, p)).toEqual({ via: "openai_chat", basis: "declared" });
    // Anthropic is declared by both the list at the address it is no longer at and the list at its address.
    expect(modelRoute({ name: "m", sources: [listed("https://host.example/v1", ["anthropic"]), listed("https://other.example/v1", ["anthropic"])] }, p)).toEqual({ via: "anthropic", basis: "declared" });
    // Nothing usable: Responses is not on the provider, Anthropic is on an address that did not list it.
    expect(modelRoute({ name: "m", sources: [listed("https://host.example/v1", ["anthropic"]), listed("https://old.example", ["openai_responses"])] }, p)).toEqual({
      unavailable: "address_changed",
      declared: ["openai_responses", "anthropic"],
    });
  });

  it("declarationsOf: every declaration, and those this provider serves where they were declared", () => {
    const p = withOverrides("https://host.example", false, ["openai_chat", null], ["anthropic", "https://other.example/v1"]);
    const sources = [listed("https://host.example/v1", ["anthropic", "openai_chat"]), listed("https://old.example", ["gemini", "openai_responses"])];
    expect(declarationsOf({ name: "m", sources }, p)).toEqual({ declared: ["openai_chat", "openai_responses", "anthropic", "gemini"], usable: ["openai_chat"] });
    expect(declarationsOf({ name: "m" }, p)).toEqual({ declared: [], usable: [] });
    expect(declarationsOf({ name: "m", sources: null }, p)).toEqual({ declared: [], usable: [] });
  });

  it("whose model it is comes from a listing at an address the provider still serves, whichever order the sources are in", () => {
    // The main address was edited: the Google listing is kept from the old address, and the current listing at the new
    // one says Anthropic. Both declare Gemini, which this provider serves through its own override.
    const p = withOverrides("https://new.example", false, ["anthropic", null], ["gemini", "https://new.example/v1"]);
    const kept = listed("https://old.example", ["gemini"], "google");
    const current = listed("https://new.example/v1", ["anthropic", "gemini"], "anthropic");
    for (const sources of [
      [kept, current],
      [current, kept],
    ]) {
      expect(modelRoute({ name: "my-private-model", sources }, p)).toEqual({ via: "anthropic", basis: "declared" });
    }
    // Nothing at a current address names a maker: a kept listing contributes nothing, its word on the maker neither —
    // the catalogue decides (an unknown name: the preference of "other").
    const unnamed = listed("https://new.example/v1", ["anthropic", "gemini"], "custom");
    for (const sources of [
      [kept, unnamed],
      [unnamed, kept],
    ]) {
      expect(modelRoute({ name: "my-private-model", sources }, p)).toEqual({ via: "anthropic", basis: "declared" });
      expect(modelRoute({ name: "gemini-2.5-pro", sources }, p)).toEqual({ via: "gemini", basis: "declared" });
    }
  });

  it("a listing at an address that still serves another interface, but not one it declared, contributes nothing — in either order", () => {
    // Only Chat is still at the old address; Anthropic and Gemini moved to the new one. The Google listing kept from the
    // old address declared Gemini, which is not served there any more.
    const p = withOverrides("https://old.example", false, ["openai_chat", null], ["anthropic", "https://new.example/v1"], ["gemini", "https://new.example/v1"]);
    const kept = listed("https://old.example/v1", ["gemini"], "google");
    const current = listed("https://new.example/v1", ["anthropic", "gemini"], "anthropic");
    for (const sources of [
      [kept, current],
      [current, kept],
    ]) {
      expect(modelRoute({ name: "my-private-model", sources }, p)).toEqual({ via: "anthropic", basis: "declared" });
      expect(declarationsOf({ name: "my-private-model", sources }, p)).toEqual({ declared: ["anthropic", "gemini"], usable: ["anthropic", "gemini"] });
    }
  });

  it("the order of the sources never changes the route: every permutation of every fixture answers the same", () => {
    const p = withOverrides("https://old.example", false, ["openai_chat", null], ["anthropic", "https://new.example/v1"], ["gemini", "https://new.example/v1"]);
    const pool: ModelSource[] = [
      listed("https://old.example/v1", ["gemini"], "google"),
      listed("https://old.example/v1", ["openai_chat"], "openai"),
      listed("https://new.example/v1", ["anthropic", "gemini"], "anthropic"),
      listed("https://new.example/v1", ["gemini", "anthropic"], "google"),
      listed("https://new.example/v1", [], "google"),
      listed("https://gone.example/v1", ["anthropic"], "anthropic"),
      { address: "https://new.example/api/models", kind: "sibling", declared: ["anthropic", "openai_chat"], ownedBy: "claude" },
      { address: "https://old.example", kind: "catalogue", ownedBy: "vertex" },
    ];
    const permutations = <T>(items: T[]): T[][] => (items.length <= 1 ? [items] : items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest])));
    for (let bits = 1; bits < 1 << pool.length; bits++) {
      const chosen = pool.filter((_, i) => (bits & (1 << i)) !== 0);
      if (chosen.length > 4) continue;
      for (const name of ["my-private-model", "claude-sonnet-5-5", "gemini-2.5-pro"]) {
        const first = modelRoute({ name, sources: chosen }, p);
        for (const order of permutations(chosen)) expect([bits, name, modelRoute({ name, sources: order }, p)]).toEqual([bits, name, first]);
      }
    }
  });

  it("a value that is not the wire literal declares nothing: a Gemini-only model is called through Gemini", () => {
    const p = follows("https://host.example", "gemini");
    expect(mapEndpointTypes([" OpenAI ", "OPENAI"])).toEqual([]);
    expect(modelRoute({ name: "gemini-2.5-pro", sources: [listed("https://host.example", mapEndpointTypes([" OpenAI ", "OPENAI"]))] }, p)).toEqual({ via: "gemini", basis: "family" });
    // …and the literal itself is a declaration, which this provider does not serve.
    expect(modelRoute({ name: "gemini-2.5-pro", sources: [listed("https://host.example", mapEndpointTypes(["openai"]))] }, p)).toEqual({ unavailable: "interface_off", declared: ["openai_chat"] });
  });
});

describe("modelRoute: 3. the family, for a model that declares nothing", () => {
  it("anthropic → Anthropic, google → Gemini, anything else → OpenAI Chat, when the provider has it; an unknown family is the default", () => {
    const p = follows("https://host.example", ...ENDPOINT_ORDER);
    const table: Array<[string, Protocol, "family" | "default"]> = [
      ["claude-sonnet-5-5", "anthropic", "family"],
      ["gemini-2.5-pro", "gemini", "family"],
      ["gpt-6-sol", "openai_chat", "family"],
      ["my-private-model", "openai_chat", "default"],
    ];
    for (const [name, via, basis] of table) {
      expect([name, modelRoute({ name }, p)]).toEqual([name, { via, basis }]);
      expect([name, modelRoute({ name, sources: [{ address: "https://host.example", kind: "list" }] }, p)]).toEqual([name, { via, basis }]);
    }
  });

  it("owned_by decides before the catalogue: what a relay says of a name it alone knows, and of one the catalogue knows", () => {
    const p = follows("https://host.example", ...ENDPOINT_ORDER);
    const table: Array<[string, Protocol]> = [
      ["anthropic", "anthropic"],
      ["claude", "anthropic"],
      ["google", "gemini"],
      ["vertex-ai", "gemini"],
      ["openai", "openai_chat"],
      ["deepseek", "openai_chat"],
    ];
    for (const [ownedBy, via] of table) {
      expect([ownedBy, modelRoute({ name: "my-private-model", sources: [listed("https://host.example", [], ownedBy)] }, p)]).toEqual([ownedBy, { via, basis: "family" }]);
    }
    expect(modelRoute({ name: "claude-sonnet-5-5", sources: [listed("https://host.example", [], "openai")] }, p)).toEqual({ via: "openai_chat", basis: "family" });
    // An owned_by that names nobody falls to the catalogue; the first source that names one decides.
    expect(modelRoute({ name: "claude-sonnet-5-5", sources: [listed("https://host.example", [], "custom"), listed("https://host.example", [], "google")] }, p)).toEqual({ via: "gemini", basis: "family" });
    // An owned_by that is not the wire literal names another maker: GOOGLE is not Google.
    expect(modelRoute({ name: "gemini-2.5-pro", sources: [listed("https://host.example", [], "GOOGLE")] }, p)).toEqual({ via: "openai_chat", basis: "family" });
  });

  it("the family's interface is not on the provider: the default decides", () => {
    expect(modelRoute({ name: "claude-sonnet-5-5" }, follows("https://host.example", "openai_chat", "gemini"))).toEqual({ via: "openai_chat", basis: "default" });
    expect(modelRoute({ name: "gemini-2.5-pro" }, follows("https://host.example", "anthropic"))).toEqual({ via: "anthropic", basis: "default" });
    expect(modelRoute({ name: "gpt-6-sol" }, follows("https://host.example", "anthropic", "openai_responses"))).toEqual({ via: "openai_responses", basis: "default" });
  });

  it("a model that declares something is never routed by its family", () => {
    const p = follows("https://host.example", ...ENDPOINT_ORDER);
    // A Claude model that declares only Responses gets Responses, though Anthropic is its family's.
    expect(modelRoute({ name: "claude-sonnet-5-5", sources: [listed("https://host.example", ["openai_responses"])] }, p)).toEqual({ via: "openai_responses", basis: "declared" });
  });
});

describe("modelRoute: 4. the default", () => {
  it("OpenAI Chat when the provider has it, else the first interface in ENDPOINT_ORDER, whatever order the rows are in", () => {
    expect(modelRoute({ name: "my-private-model" }, follows("https://host.example", "gemini", "openai_chat", "anthropic"))).toEqual({ via: "openai_chat", basis: "default" });
    expect(modelRoute({ name: "my-private-model" }, follows("https://host.example", "gemini", "openai_responses", "anthropic"))).toEqual({ via: "openai_responses", basis: "default" });
    expect(modelRoute({ name: "my-private-model" }, follows("https://host.example", "gemini", "anthropic"))).toEqual({ via: "anthropic", basis: "default" });
    expect(modelRoute({ name: "my-private-model" }, follows("https://host.example", "gemini"))).toEqual({ via: "gemini", basis: "default" });
  });

  it("a provider always has an interface: none is a programming error", () => {
    expect(() => modelRoute({ name: "my-private-model" }, follows("https://host.example"))).toThrow();
  });
});

describe("a provider of one interface: every model is called through it, as before", () => {
  it("a model the migration pinned stays on the provider's interface, whatever it is and whatever it declares", () => {
    for (const protocol of PROTOCOLS) {
      const p = follows("https://host.example", protocol);
      const others = ENDPOINT_ORDER.filter((other) => other !== protocol);
      for (const name of ["gpt-6-sol", "claude-sonnet-5-5", "gemini-2.5-pro", "my-private-model"]) {
        expect([protocol, name, modelRoute({ name, interface: protocol, interfaceBy: "migration" }, p)]).toEqual([protocol, name, { via: protocol, basis: "owner" }]);
        // …even where the listing says the model is served on the three other interfaces.
        const declared = [listed("https://host.example", others, "openai")];
        expect([protocol, name, modelRoute({ name, interface: protocol, interfaceBy: "migration", sources: declared }, p)]).toEqual([protocol, name, { via: protocol, basis: "owner" }]);
        // A model added by hand, which declares nothing, has nowhere else to go either (its family's interface or the default).
        expect([protocol, name, modelRoute({ name }, p).via]).toEqual([protocol, name, protocol]);
      }
    }
  });
});

describe("keyMaySend: a saved key goes only to an origin it was entered for", () => {
  const origins = ["https://host.example", "https://other.example:8443"];

  it("the same origin, whatever the path", () => {
    for (const url of ["https://host.example", "https://host.example/v1/chat/completions", "https://host.example:443/v1/models?x=1", "https://HOST.example/v1", "https://host.example/v1beta/models/gemini-3:generateContent"]) {
      expect([url, keyMaySend(url, origins)]).toEqual([url, true]);
    }
    expect(keyMaySend("https://other.example:8443/v1/messages", origins)).toBe(true);
    expect(keyMaySend("http://127.0.0.1:9999/v1/models", ["http://127.0.0.1:9999"])).toBe(true);
  });

  it("another host, another port, another scheme, a look-alike host, a host in the path, a URL with credentials, a text that is no URL: nothing is sent", () => {
    const refused = [
      "https://other.example/v1",
      "https://host.example:8443/v1",
      "http://host.example/v1",
      "https://host.example.evil.test/v1",
      "https://evil.test/https://host.example",
      "https://sub.host.example/v1",
      "https://user:pw@host.example/v1",
      "//host.example/v1",
      "host.example/v1",
      "not a url",
      "",
    ];
    for (const url of refused) expect([url, keyMaySend(url, origins)]).toEqual([url, false]);
  });

  it("no origin, or an origin that is none: nothing is sent", () => {
    expect(keyMaySend("https://host.example/v1", [])).toBe(false);
    for (const origin of ["", "host.example", "https://", "null", "data:text/plain,x", "ftp://host.example"]) expect([origin, keyMaySend("https://host.example/v1", [origin])]).toEqual([origin, false]);
  });

  it("an origin is compared as the URL parser writes it", () => {
    expect(keyMaySend("https://host.example/v1", ["https://HOST.example:443"])).toBe(true);
    expect(keyMaySend("https://host.example/v1", ["https://host.example/"])).toBe(true);
  });

  it("only a bare origin in the stored set counts: an entry with a path, credentials, a query or a fragment allows nothing", () => {
    for (const entry of [
      "https://host.example/v1",
      "https://host.example/v2",
      "https://host.example//",
      "https://user:pw@host.example",
      "https://user@host.example",
      "https://@host.example",
      "https://host.example?",
      "https://host.example/?x=1",
      "https://host.example#",
      "https://host.example/#frag",
      " https://host.example",
      "https://host.example ",
      "https://host.example\\",
      "https:host.example",
      "https:/host.example",
    ]) {
      expect([entry, keyMaySend("https://host.example/v1/chat/completions", [entry])]).toEqual([entry, false]);
    }
    // A bad entry beside a good one does not spoil the good one.
    expect(keyMaySend("https://host.example/v1", ["https://user:pw@evil.test", "https://host.example"])).toBe(true);
  });
});
