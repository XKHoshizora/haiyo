# One connector, several products — the short design before the other five are wired

Status: design for review (2026-12-10). Not built. Settles the open points left by the two product lanes (`lane/extcodex`: Codex;
`lane/extacp`: Antigravity, OpenCode, DeepSeek Harness over ACP — all new files, nothing wired) so they can be merged and each
product opened after its own real-machine check. Builds on `2026-12-01-external-agents-design.md`, `2026-12-08-external-agents-wiring.md`
and `2026-12-08-external-key-billing.md`.

## What is in the way today

`app/connector/src/main.ts` knows one product: it exits when Claude Code is not installed, claims `products: ["claude_code"]` at
pairing, builds `ClaudeProduct` for every connection, `--key` asks for an Anthropic key, `--model` is Claude Code's. The site is
already general: an external Agent names its product (`external_agents.product`), the pairing stores what the computer found, the
card offers the products `FORMS` lists.

## The whole of it

```
 pairing:   connector looks for every product it knows ──► claims the ones installed ──► the card offers those the site has opened
 connect:   each paired Agent's connection is told its product by the site ──► the connector builds that product for that connection
 a run:     unchanged — the product's own launch, the same RunInput / RunEnd
```

1. **A product describes itself in one record** (`products/index.ts`): its id, how to find its binary, how to build it, which
   vendor's key it can be paid with (or none), its default model, and whether it can bound and report a key launch's cost. `main.ts`
   reads the list; nothing in it names a product.
2. **The product belongs to the connection, and the site says which.** A connection is one Agent's; the site stored that Agent's
   product when it was made. The site's answer to a connection's hello carries it; the connector builds that product for that
   connection. A product not installed any more: that one connection reports `product_missing` for its runs and the window says so
   once; the other Agents on the computer keep working. The connector starts when at least one known product is installed.
3. **Keys are per vendor.** A remembered key is kept under (site, vendor) — today's Anthropic key moves to `anthropic` unread and
   unchanged. `--key` asks for the key of each vendor that a paired Agent here can be paid with, one at a time, Enter to skip; a
   product is handed only its own vendor's key, through that product's own variable, and no other key is in its environment.
4. **A product that cannot bound a key launch is not offered to other people on a key.** Claude Code reports each launch's cost and
   takes a budget flag — that is what lets another person's message spend the owner's key up to a known amount (key billing D5).
   A product without both gets no `full` form on a key: on its owner's key it answers its owner only (`owner_only`), where every
   launch is the owner's own act, as using the product by hand would be. No estimate, nominal charge or cap of our own is invented
   for it; when a product gains a budget flag and a cost report, its record says so and the form follows from the same check.
5. **`--model`** stays one word and applies to the product that is alone on the computer; with several products connected each
   uses its own safe default, and choosing a model per Agent belongs on the Agent's page on the site (later, with the other
   per-Agent settings), not in the window's command.
6. **Opening a product** is what it has been for Claude Code: its launch block reviewed, its checklist run once on a real install
   (the lanes list them: Codex C1–C4, L1–L7, A1; the ACP products' own), then its line in `FORMS`. Until then it is installed-but-
   not-offered: found at pairing, never on the card.

## Order

1. This design into `main.ts` with Claude Code alone (no behaviour change; the connector's tests as they are, plus: two Agents of
   two products on one computer each launch their own; a missing product stops only its own; a key reaches only its vendor's product).
2. Merge `lane/extcodex`, review once, run Codex's checklist on the real install, open it.
3. `lane/extacp` the same way: DeepSeek Harness (the only one that earned `full`), then Antigravity and OpenCode (`owner_only`).
4. Hermes: no usable launch was found (E13); stays out until one exists. The cloud three follow the site's MCP design, not this one.

## Not in this

Publishing the connector to npm (the package name is the owner's choice); the Mac run of the same checklists; pictures returned by a
product as files; post-quantum pairing (`2026-12-09-connector-pq-identity.md`, its own build).
