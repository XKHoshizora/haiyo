# Provider model defaults at a7dfdb40

Paths below start in app/service/src. P means providers, R means models/resolve.ts, W means app/web/src, and pages are under W/pages.

## What reaches storage

* Create and replace go through P/routes.ts:82–93,299–309,407,417,520–532. Neither consults the catalogue. The request supplies the name, vision/pdf/reasoning (each omitted becomes false), contextTokens (omitted becomes the configured default, normally 16,000, config.ts:1350), and optional reasoningLevels, tools and interface. Levels require reasoning true. P/store.ts:279–298,391–396,465–486 replaces flags, context and levels, retains omitted tools and interface by name, clears interface on null, marks a protocol owner, and preserves sources and learned results. Omitting the model list keeps existing models.
* Web manual addition starts false/false/false, blank context, no levels (Providers.jsx:1318). Sync gets hints and route previews from /models/list, which writes only a listing revision (P/routes.ts:688–702). W/data/actions.js:1336–1351 and Providers.jsx:320–329 copy suggested flags, clamp known context and preselect known levels for reasoning models. Providers.jsx:259–305,523–541,1507–1508,1608–1619 sends whole changed lists including untouched suggestions, omitting blank context, unrestricted levels, unchanged tools and interface. Applying a revision updates sources (P/store.ts:475,637–649).
* Confirmed API refresh (P/routes.ts:712–740, P/store.ts:518–532) skips existing names, adds false/false/false and default context without consulting hints, no levels/tools/interface. It also refreshes sources.
* Tool outcomes write only learned[protocol].tools (agents/port-impl.ts:4519,4578, P/store.ts:743–789). Migration ../migrations/085_provider_endpoints.sql:83–93 pinned the original protocol and moved legacy tools to learned. Downgrade at 222–236 flattens them.

## What runs and what shows

P/store.ts:84–119,141–148,232 drops malformed and duplicate entries. R:270–321 resolves by stored name. agents/store.ts:331–353 checks route, context and levels on selection.

* Vision and PDF false omit direct inputs (agents/context.ts:1172,1448–1460). Images have a composer warning (AgentChatBits.jsx:35–38, ChatView.jsx:360). Both omissions can reduce answer quality.
* Reasoning false forces none, suppresses the Chat switch and loses thinking timeout treatment (models/gateway.ts:372,590). P/routes.ts:598–628 also tests through the selected interface at none using this flag. R:155–193 uses stored levels or broad fallback, gating Chat max by catalogue, mapping Gemini max to xhigh, rounding down silently. Extra levels risk rejection.
* R:175–176,203–206 substitutes hinted context only on equality with today's default. Small windows squeeze thinking, history and tools (agents/context.ts:1047, agents/port-impl.ts:2438–2452,2580–2589,2784,2952,3491,3629,3894,3983). Also affects metering/owner-call.ts:146–150, errands/limits.ts:207 and memory/call.ts:82.
* P/store.ts:155–156 gives owner tools priority over learned on the active interface. False silently suppresses offers, unknown permits them (agents/port-impl.ts:1489,2361,3508,3555). Catalogue tools only inform marks.
* P/interfaces.ts:275–315 prefers enabled owner pins or single-interface migration pins, then usable declarations, family from sources or catalogue, then endpoint order. A changed family can silently change protocol, destination and learned tools. Unusable declarations block. See R:137–140,284–289 and P/store.ts:674–704,750. P/probe.ts:375–391 uses chat/reasoning/family for detection. P/catalogue.ts:52, P/probe.ts:519 and P/listing-reads.ts:118 supply host fallback lists.
* P/hints.ts:168–173,184–198,218–235,285 returns flags, chat, label, context and family even by prefix, else name guesses. Only exact/undated matches report levels and abilities (shared ids intersect abilities). P/routes.ts:57–62,216–217,242–254 exposes stored fields, live route, learned tools, reported abilities and levels only if reasoning. W/data/model.js:2357–2383 feeds Providers.jsx:412,506–585,623–667,693 and ModelPicker.jsx:29–53,93,167–186. Raw context can disagree with calls. Marks use owner then learned then reported tools (W/ui/ModelMarks.jsx:41–47). Effective thinking appears in Agents.jsx:923–930 and AgentChatBits.jsx:349.

## Site models

config.ts:114–126 and R:237–265 supply protocol, endpoint, model, limits, flags, levels, switch, tools (default true), tier and prices. site-models.ts:32,132 allows label/tier/price/shelf overrides. Same downstream risks. Vision also selects descriptions (agents/look-writer.ts:44–47). models/routes.ts:89–92,126–144 adds only catalogue audio/video inputs and image/video/audio outputs by called model then unknown-name fallback to id. See metering/others.ts:420–422, W/data/model.js:2437–2453 and ModelPicker.jsx:141–152.

## Measured mismatches

From app/service run `node --import tsx ../../.work-ref/audit-levels.mjs`. 625/697 entries exceed 16,000. Of 115 listing levels, excluding universal none, listed differs only on Gemini (53 lose max, 15 gain xhigh). Unlisted overoffers on Chat 62, Responses 77 and Anthropic 77. Gemini differs on 100 (47 extras only, 38 mapping only, 15 both).

## Ownership and smallest fix

Vision, PDF, reasoning and context have no provenance. Levels conflate suggestions with selections and absence with explicit unrestricted. Only tools and interface distinguish current owner intent. Store sparse overrides, including explicit false, 16,000 and unrestricted levels. Resolve once for display, selection and calls from overrides, exact/undated hints, then conservative defaults. Keep learned tools and routing rules separate. Send only edits, support reset to automatic. Preserve ambiguous legacy values and disclose today's context heuristic until owners opt into automatic. No silent rewrite can recover lost intent.
