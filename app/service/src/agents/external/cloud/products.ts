/**
 * Assistants that live in a vendor's cloud and reach Haiyo by URL (docs/design/2026-12-13-haiyo-mcp-connector.md, "First slice,
 * 2026-12-16"): WHICH there are, and the one address each may be sent a sign-in's code at. Nothing else says what a client is: its name,
 * logo and links are its own words and are never read, kept or shown (the consent page shows the product's name from here and the
 * address's host). This file imports nothing, so the configuration can read it.
 *
 * A product here is not open yet. `EXTERNAL {"cloud": [...]}` names the open ones (config.ts `ExternalSwitch`): none by default, and each
 * only after its whole way was walked by hand against the real app.
 */
export const CLOUD_PRODUCTS = ["claude_app", "chatgpt", "grok"] as const;
export type CloudProduct = (typeof CLOUD_PRODUCTS)[number];
export const isCloudProduct = (p: string): p is CloudProduct => (CLOUD_PRODUCTS as readonly string[]).includes(p);

/**
 * Each product's one redirect address, compared as a string, character by character.
 * - `claude_app`: claude.com/docs/connectors/building/authentication.md, "Callback URLs" (read 2026-12-16): the web, the desktop app, the
 *   phone and Cowork share it. Claude Code's loopback address is not taken: a program on the person's computer connects through the
 *   connector, and any local process could claim a loopback address.
 * - `chatgpt`: developers.openai.com/plugins/build/auth.md, "Redirect URL" (read 2026-12-16): the stable address, which it uses with a
 *   server that says who it is in every answer (`iss`), as this one does. dots cannot be told apart from ChatGPT by it.
 * - `grok`: REPORTED, not documented by xAI: Cursor's staff and a connector's maker on forum.cursor.com (threads 171877 and 179353). It is
 *   registered together with a custom scheme and a loopback address, which are not kept. Open it only once seen with the real app.
 * Muse has no row: no address of it is known.
 */
export const CLOUD_REDIRECTS: Readonly<Record<CloudProduct, string>> = {
  claude_app: "https://claude.ai/api/mcp/auth_callback",
  chatgpt: "https://chatgpt.com/connector_platform_oauth_redirect",
  grok: "https://www.cursor.com/agents/mcp/oauth/callback",
};

/** Where the endpoint is served; with the site's origin in front, the resource every token is for. */
export const CLOUD_MCP_PATH = "/api/mcp";
/** The one thing a token allows: this Agent's private chat with its owner. */
export const CLOUD_SCOPE = "haiyo.agent";
