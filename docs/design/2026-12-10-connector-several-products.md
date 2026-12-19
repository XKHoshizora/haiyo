# One connector, several products — the short design before the other five are wired

Status: design for review (2026-12-10). Not built. Settles the open points left by the two product lanes (`lane/extcodex`: Codex;
`lane/extacp`: Antigravity, OpenCode, DeepSeek Harness over ACP — all new files, nothing wired) so they can be merged and each
product opened after its own real-machine check. Builds on `2026-12-01-external-agents-design.md`, `2026-12-08-external-agents-wiring.md`
and `2026-12-08-external-key-billing.md`.
**Status, 2026-12-19:** built and shipped (see `app/connector/src/products/index.ts`).

## What is in the way today

`app/connector/src/main.ts` knows one product: it exits when Claude Code is not installed, claims `products: ["claude_code"]` at
pairing, builds `ClaudeProduct` for every connection, `--key` asks for an Anthropic key, `--model` is Claude Code's. The site is
already general: an external Agent names its product (`external_agents.product`), the pairing stores what the computer found, the
card offers the products `FORMS` lists.

## The whole of it (revision 2, after the independent review — Codex 2026-12-10: REWORK, eight findings, all true and taken)

```
 pairing:   the owner picks the product on the card ──► the connector claims what is installed ──► the site binds THAT product to the connection
 connect:   the site's authenticated `ready` names the connection's product ──► it must equal what the connector stored at pairing
 a run:     unchanged — the window's one instance of that product launches it
```

1. **A product describes itself in one record** (`products/index.ts`): id, how to find its binary, how to build it, which vendor's
   key it can be paid with (or none), how a model name for it must look and its safe default, whether it can bound and report a key
   launch's cost. `main.ts` reads the list; nothing in it names a product.
2. **The product is bound to the connection at pairing, on both sides** (review §1: a connection can have no Agent yet at the
   handshake and several later, and an offer names neither Agent nor product — so "ask which Agent" cannot work). The owner's
   choice on the card is checked against what the connector found installed and stored with the connection; every Agent made on
   that connection is of that product (creation refuses another, concurrent creates included). The connector stores it with the
   pairing; `ready` must name the same one before any offer is accepted — an unknown or different product stops that connection
   before a key is read or anything is launched. Binary gone: that connection's runs end `product_missing`; the others keep working.
3. **Old pairings and old connectors** (review §2): a stored pairing without a product — both existing file formats — is
   `claude_code`, unchanged. A connection bound to any other product is attached only for a connector that understands products
   (the existing "upgrade required" answer otherwise), so an old connector can never run Claude Code for a Codex Agent.
4. **One instance of a product per window**, shared by that window's connections of that product (review §8: Codex allows one
   launch at a time in its home; an instance per connection would run two).
5. **Keys are per vendor, and the Anthropic key does not move** (review §5): its existing entry, payload and forget marker stay
   exactly as they are; other vendors get entries of their own. Every vendor's key is taken out of the environment before any
   helper starts. Saving after a first success and refusals belong to the vendor that launched. `--forget-key` forgets all of the
   site's. Whether a connection "has a key" is told to the site per connection, from its own product's vendor.
6. **A product that cannot bound a key launch is not offered to other people on a key** — on its owner's key it answers its owner
   only (`owner_only`), where every launch is the owner's own act. That is every product of the two lanes except Claude Code today,
   **DeepSeek Harness included** (review §3: its launch ignores the budget and reports no cost; the first draft was wrong to call
   it `full`). The site already enforces `owner_only` on every path — a visitor's @ or direct message waits for the owner, errands
   refuse it, friend chats are closed to external Agents (review §3, checked) — and one test exercises them with a cost-blind
   product holding a key.
7. **OpenCode is opened with one provider** (review §4: it sends the key to whatever provider the model's prefix names). Its record
   fixes the provider; a model of another prefix is refused before any key is looked up.
8. **`--model`** (review §6): applied when the pairings this window serves are of one product (several Agents of it included), and
   checked by that product's record; with more than one product it is refused before connecting, with the reason. Without the flag
   each product uses its own safe default.
9. **`FORMS` is the one gate for opening a product** (review §7): creation and the model list validate against the full product
   list and offer what `FORMS` lists; the card's wording comes from the form actually offered (an `owner_only` product never
   promises replies to others).

## Order

1. This design into the connector and the site with Claude Code alone (no behaviour change for existing pairings — tested with
   both stored formats and with an old connector against a new site; plus: two products on one computer each launch their own; a
   missing product stops only its own; a key reaches only its vendor's product; a `ready` naming another product stops the connection).
2. Merge `lane/extcodex`, review once, run Codex's checklist on the real install, open it.
3. `lane/extacp` the same way: DeepSeek Harness, Antigravity, OpenCode — each `owner_only` on its owner's key.
4. Hermes: no usable launch was found (E13); stays out until one exists. The cloud three follow the site's MCP design, not this one.

## Not in this

Publishing the connector to npm (the package name is the owner's choice); the Mac run of the same checklists; pictures returned by a
product as files; post-quantum pairing (`2026-12-09-connector-pq-identity.md`, its own build).
