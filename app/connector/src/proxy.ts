/**
 * The owner's own way out to the network, as programs read it (2026-12-16: kept for every launch, cli/claude.ts `KEEP`): the proxy
 * variables, each in either case outside Windows (where a name has none). `NO_PROXY` only names exceptions.
 */
export const PROXY_NAMES = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"] as const;
/** Those whose value is a proxy a launch goes out through. */
const GOES_THROUGH: ReadonlySet<string> = new Set(["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"]);

/**
 * (2026-12-16, the controller's ruling on keeping the proxy) The proxies every launch goes out through, as the window says them: each proxy
 * variable a launch keeps, read as a launch reads names, by its host and port alone — a user name or a password its address may carry, and
 * its path, are never taken — each once; `null` for one whose address cannot be read. Empty: no proxy.
 */
export function proxyHosts(parent: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform = process.platform): Array<string | null> {
  const out = new Set<string | null>();
  for (const [k, v] of Object.entries(parent)) {
    if (v === undefined || v.trim() === "") continue;
    const name = k.toUpperCase();
    if (!GOES_THROUGH.has(name) || (platform !== "win32" && k !== name && k !== name.toLowerCase())) continue;
    let host: string | null;
    try {
      // An address written without its scheme (`127.0.0.1:7890`, as many tools take it) is read as one with `http://`.
      host = new URL(v.includes("://") ? v.trim() : `http://${v.trim()}`).host || null;
    } catch {
      host = null;
    }
    out.add(host);
  }
  return [...out];
}
