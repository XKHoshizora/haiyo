/**
 * The ids of the uses the site makes of outside keys — SLOTS (docs/design/2026-12-09-admin-external-services.md, revision 3; src/site-keys.ts
 * keeps a key under one, `site_secrets.name`). An id is STABLE: it says what the use is wired to, never where it stands in the
 * configuration — so reordering the site models or swapping the judgement model's channels leaves every stored key with the service it
 * was typed for (a positional id would have moved it to another, unnoticed).
 * - a chat-model key: `chat_models:<its variable's name>` — the variable is the identity of that wiring; models naming it share the slot;
 * - a judgement channel: `judge:<its address's host>`, lower-case; a later channel on a host an earlier one has: `:2`, `:3` after it,
 *   in order (the one case where order still tells two apart: two channels on one host swap ids when they swap places);
 * - `image`, `image_edit`, `web_search`, `mail`, `push` (the APNs signing key with its id, revision 5): there is one of each.
 *
 * An id is at most 64 characters of letters, digits, `.`, `_`, `:` and `-`: what the table's column and an audit row's token hold
 * (src/admin/audit.ts `AUDIT_ID` — hence `:2` and not `#2`: an audit row could not name `#`). A configuration that would give a longer
 * or other id is refused at start (config.ts), as an over-long variable name is.
 *
 * No imports: config.ts checks the ids at start, and src/site-keys.ts (which imports config.ts) builds them.
 */

export const SITE_KEY_SLOT_MAX = 64;

const SLOT_SHAPE = /^(?:chat_models:[A-Za-z_][A-Za-z0-9_]*|judge:[a-z0-9._-]+(?::[1-9][0-9]?)?|image|image_edit|web_search|mail|push)$/;

/** Whether `s` is a slot id by its shape and length (whether a configuration HAS it is the lookup's to say). */
export const isSiteKeySlot = (s: string): boolean => s.length <= SITE_KEY_SLOT_MAX && SLOT_SHAPE.test(s);

/** The slot of the chat-model key read from the variable `apiKeyEnv`. */
export const chatModelSlot = (apiKeyEnv: string): string => `chat_models:${apiKeyEnv}`;

/**
 * The slot of a vendor connected on 供应商 (docs/design/2026-12-16-admin-models-and-services.md, src/site-config.ts): `connection:<its id>`.
 * Its key has no deployment variable to fall back to, and it is no use of 外部服务: `isSiteKeySlot` does not take it, so `secret.set`
 * never writes one.
 */
export const connectionSlot = (connectionId: string): string => `connection:${connectionId}`;
const CONNECTION_SHAPE = /^connection:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Whether `s` is the slot of a connection (`connectionSlot`). */
export const isConnectionSlot = (s: string): boolean => CONNECTION_SHAPE.test(s);

/** The slot a site model's key is kept under: its connection's (`keySlot`), else its deployment variable's (`chatModelSlot`). */
export const siteModelSlot = (m: { keySlot?: string; apiKeyEnv?: string }): string => m.keySlot ?? chatModelSlot(m.apiKeyEnv ?? "");

/** The slot of each judgement channel, in the channels' order (see the head). An address that is none gives an id that is no slot. */
export function judgeSlots(channels: ReadonlyArray<{ url: string }>): string[] {
  const seen = new Map<string, number>();
  return channels.map((channel) => {
    let host = "";
    try {
      host = new URL(channel.url).hostname.toLowerCase();
    } catch {
      // (Not an address: `judge:` — refused wherever a slot is checked.)
    }
    const nth = (seen.get(host) ?? 0) + 1;
    seen.set(host, nth);
    return nth === 1 ? `judge:${host}` : `judge:${host}:${nth}`;
  });
}
