/**
 * The product a pairing, a stored key or a site's `ready` from BEFORE products names (docs/design/2026-12-10-connector-several-products.md
 * §3): Claude Code, the one product there was. A stored pairing without a product — either of the two formats kept before (protocol/key.ts)
 * — is this one; so is a `ready` or a confirmed pairing from a site that names none. A module of its own: the key store and the protocol
 * read it, and neither may import the product records (which import them).
 */
export const PRODUCT_BEFORE_PRODUCTS = "claude_code";
