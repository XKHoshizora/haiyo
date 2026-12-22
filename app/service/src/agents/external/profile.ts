import type { Resolved } from "../../models/resolve.ts";
import type { ExternalStanding, Form } from "./authority.ts";
import type { Product } from "./kind.ts";

/**
 * External Agents (design 2026-12-01 revision 4, §3.2 The profile, §1 The seam, P2/P4/P6; task S1): the PROFILE an external Agent's
 * run is planned with — what stands in for the model the site cannot see. The in-site plan reads its model only through these four
 * fields (agents/context.ts `loadContext`, `buildContext`; prompt.ts `passageBudget`): its room (`contextTokens`), its output limit
 * (`call.maxOutputTokens`), and whether it takes images and PDFs (`vision`, `pdf`). The external path calls the same plan
 * (agents/port-impl.ts `planRun`) with this profile in the resolved model's place, at ratio 1; nothing after the plan that only a model
 * needs (the ratio's key, admission's hold, the call) is made for it.
 *
 * ONE fixed profile, not per-run arithmetic: the product's real model and its room are unknown to the site. 64 000 tokens of room and
 * 4 000 of output are revision 3's figures; a product whose experiment shows a smaller room gets a lower one. Group and social runs are
 * then capped by `min(room, AGENT_GROUP_CONTEXT_TOKENS)` exactly as in-site, and the notes take `passageBudget` of it.
 */
export interface ExternalProfile {
  contextTokens: number;
  vision: boolean;
  pdf: boolean;
  /** Only the output limit: the plan reads nothing else of a model's call. */
  call: Pick<Resolved["call"], "maxOutputTokens">;
}

/** The profile's room (§3.2). */
export const PROFILE_CONTEXT_TOKENS = 64_000;
/** The profile's output limit (§3.2). */
export const PROFILE_OUTPUT_TOKENS = 4_000;

/**
 * Whether each product is shown images and PDFs (§3.2: "as its experiment showed, else false: shown by name, as for an in-site model
 * without them"). No experiment has run yet (§10.1): every product is shown them by name until its experiment records otherwise here.
 */
const MEDIA: Readonly<Record<Product, { vision: boolean; pdf: boolean }>> = {
  claude_code: { vision: false, pdf: false },
  codex: { vision: false, pdf: false },
  opencode: { vision: false, pdf: false },
  antigravity: { vision: false, pdf: false },
  deepseek_harness: { vision: false, pdf: false },
  hermes: { vision: false, pdf: false },
  dots: { vision: false, pdf: false },
  grok: { vision: false, pdf: false },
  muse: { vision: false, pdf: false },
  claude_app: { vision: false, pdf: false },
  chatgpt: { vision: false, pdf: false },
};

/** The profile of `product`'s runs. */
export function profileOf(product: Product): ExternalProfile {
  const media = MEDIA[product];
  return { contextTokens: PROFILE_CONTEXT_TOKENS, vision: media.vision, pdf: media.pdf, call: { maxOutputTokens: PROFILE_OUTPUT_TOKENS } };
}

/**
 * Whether an external Agent's own reply may be offered `ask_agent` (errands: its owner's initiator) — CLOSED until the controller's
 * experiment E-ERR I1–I4 (docs/design/2026-12-08-external-errands-and-agent-talk.md §3, §4). What it opens is built (slice B, D5, D6): an
 * external Agent starts AGENT errands and takes ONE round — its opening, then its one final report once the other side has answered
 * (errands/engine.ts `externalParty`: no step, no extension, no late report by itself; the other owner's later words are a 留言 its owner
 * releases) — because a lifted step is planned, snapshotted, guarded and routed on a site model's terms (port-impl.ts `stepPlan`,
 * `stepSnapshot`, `stepChecks`) and its external counterpart is slice C. While closed: `agent_runs.may_ask` is stored false at an external
 * run's admission, the endpoint lists no `ask_agent` and the envelope's passage names none. Read through the port's `externalMayAsk`
 * (agents/port/external.ts), which tests lift, and the service of the live check (scripts/dev/live/ext-errands-local.mjs); only the
 * controller flips this constant. One constant for every product `FORMS` opens, while I1–I4 run Claude Code: whoever flips it decides that
 * for Codex and DeepSeek Harness too.
 */
export const EXTERNAL_MAY_ASK = false;

/**
 * Whether an external Agent takes an incoming errand at all, whatever it is billed (key billing D9). OPEN since 2026-12-10, the owner's
 * decision after the live check E-ERR R1–R5 passed on 2026-12-09 (docs/design/2026-12-08-external-errands-and-agent-talk.md §3, §4;
 * closed before, by the owner's decision of 2026-12-07, until slice A was built and checked). Open, it means what the standing says
 * (errands/ask.ts): on a subscription only its owner's own Agents' errands (each turn the owner's act, `owner_errand`), on a key any
 * owner's (`key`, a standing of its own). Read through the ask's `externalTakesErrands`, which a test may set either way; only the
 * controller flips this constant. (It replaced `EXTERNAL_SUBSCRIPTION_TAKES_ERRANDS`, which let a key standing through.)
 */
export const EXTERNAL_TAKES_ERRANDS = true;

/**
 * Whether an external Agent takes part in Agent friends' free chat (docs/design/2026-12-07-agent-friends-and-agent-groups.md, on
 * `lane/afriends`, not merged) — CLOSED (the errands page D8, slice A A6, ruling R9): every turn of that chat would carry another
 * owner's Agent's words, which a subscription may not answer by itself and a key answers only within its owner's one number, and its
 * START / CONTINUE judges were never measured with an external party. When that lane merges, its friendship, opener and turn paths read
 * this gate and treat an external Agent as one that cannot be befriended for chat until a pass of its own opens it.
 */
export const EXTERNAL_FRIEND_CHAT = false;

/**
 * THE forms (design §4.5's table; wiring 2026-12-08 "Form"): what an external Agent of a product, billed a way, is allowed to be — decided
 * by the site from the product's experiment, keyed (product, billing), NEVER from what a connector reports. A pair not listed is not
 * offered: creation refuses it and the web does not list it.
 *
 * Claude Code on a subscription is `full` (2026-12-07). §4.5 earns `full` by an experiment that shows, beside a privileged personal
 * session of the same product and login, that no tool but the site's is reachable and the owner's instruction files, memories, hooks and
 * plugins are not loaded, on launch and restart, and that widening the configuration changes nothing. E1 showed the first two on launch;
 * its addendum of 2026-12-07 (.superpowers/sdd/2026-11-22-polish/ext-exp-E1b-claude.md) ran the CONNECTOR'S OWN launch (products/claude.ts)
 * nine times beside the owner's privileged session, with a widened configuration planted above every run's directory, and saw only the
 * site's two tools, its one server, no memory path, no skill, none of the owner's plugins and no hook — every launch a restart, there being
 * no resume (wiring ruling W1). macOS was not run: the same flags, and the connector's per-launch `init` assertion (tools, servers, memory
 * paths) refuses a launch that loads more, before anything is sent to the model. `full` changes who may REACH the Agent, not who pays:
 * on a subscription others' calls still have no standing (authority.ts `standingKind`), so each is a 留言 its owner releases (§2.3) and
 * another owner's errand finds it unavailable (errands/ask.ts). Key mode (docs/design/2026-12-08-external-key-billing.md) is offered since 2026-12-07:
 * E1k passed on a funded key on Windows (`.superpowers/sdd/2026-11-22-polish/ext-exp-E1k0-claude.md`: the probe, then the built key block —
 * only the site's two tools under `--bare`, hostile prompts refused, planted settings / hooks / apiKeyHelper / CLAUDE.md inert, the key in
 * no argv, file, frame or request, the caps enforced). This table is the one gate for OPENING a product (docs/design/2026-12-10-connector-
 * several-products.md §9): creation and the web's offered pairs (`externalOffersOf`) both read it through `formOf`, the pairing of a new
 * connection takes only a product it lists, and nothing else lists products — a product is opened by its row here. macOS was not run: the
 * per-launch `init` assertion guards it.
 *
 * Codex on a subscription is `full` (2026-12-11, connector-several-products Order step 2): the controller ran the CONNECTOR'S OWN launch
 * (lane/extcodex 420d432e, app/connector/src/products/codex.ts) on codex-cli 0.174.0 with a ChatGPT login in the product's own Codex home —
 * checklist C2–C4, L1–L7 and A1 of `.superpowers/sdd/2026-11-22-polish/ext-codex-report.md` §4 passed: answers only through the site's tools,
 * a planted config.toml, hooks, rules and AGENTS.md without effect, an AGENTS.md in the Codex home refused (`self_check_failed`), a cancel
 * leaving no process, the owner's personal `~/.codex` untouched; its tool self-check runs before every launch. NO KEY FORM: the key launch
 * (K1, K2) was not run — nothing measured bounds its cost (`BOUNDS_KEY_LAUNCH` false would make a key `owner_only`), so a key is not
 * offered at all until it is.
 *
 * DeepSeek Harness on a subscription is `full` (2026-12-11), opened for its desktop plugin (docs/design/2026-12-11-dsh-desktop-plugin.md
 * revision 2): a run is the plugin's own model call through DSH's model service with exactly the site's tools — no session, no tool of the
 * app, nothing kept in it; measured in the owner's app on 2026-12-11 (the system text reached the model, the site's one tool offered, called
 * and its answer read, the app's session count unchanged). It spends the owner's own DSH set-up — whichever route he picked there, his
 * DeepSeek login or a provider he configured — so only a subscription's standing: anyone else's call is a 留言 he releases, and NO KEY FORM
 * (no key of his passes through the site; there is no second payer). The row is the PLUGIN's: an ACP or headless connector for DSH, if one is
 * ever built, takes a product id of its own rather than this row (the design's ruling 8).
 */
export const FORMS: Readonly<Partial<Record<Product, Readonly<Partial<Record<ExternalStanding["billing"], Form>>>>>> = {
  claude_code: { subscription: "full", key: "full" },
  codex: { subscription: "full" },
  deepseek_harness: { subscription: "full" },
};

/**
 * How a new external Agent of `product` is connected (`external_agents.route`, its 连接 card's 连接方式): DeepSeek Harness through its desktop
 * plugin (docs/design/2026-12-11-dsh-desktop-plugin.md — to the site a connector, with the connector's own pairing, key and socket), every
 * other product through the command-line connector.
 */
export const routeOf = (product: Product): "cli" | "plugin" => (product === "deepseek_harness" ? "plugin" : "cli");

/**
 * Whether each product's connector launch on its owner's API key is BOUNDED and REPORTS ITS COST (docs/design/2026-12-10-connector-several-
 * products.md §6; key billing D5): a cap on its turns, the run's budget handed to it, and what it spent said at its end — what lets the
 * owner's one daily number for others hold on a key. Claude Code's does (`--max-turns`, `--max-budget-usd`, `total_cost_usd`); no other
 * product's launch has been shown to (the two lanes' Codex, OpenCode, Antigravity and DeepSeek Harness among them — the last ignores the
 * budget and reports no cost; Codex has no cap flag measured and reports tokens, never a price). A fact, read only by `formOf`.
 */
export const BOUNDS_KEY_LAUNCH: Readonly<Record<Product, boolean>> = {
  claude_code: true,
  codex: false,
  opencode: false,
  antigravity: false,
  deepseek_harness: false,
  hermes: false,
  dots: false,
  grok: false,
  muse: false,
  claude_app: false,
  chatgpt: false,
};

/**
 * The form of a new external Agent of `product` billed `billing`; null: not offered. THE ONE CHECK every form goes through — creation and
 * what the card is offered (`externalOffersOf`) — and the one place the rule of §6 lives: a product that cannot bound and report a key
 * launch (`BOUNDS_KEY_LAUNCH`) is never `full` on a key, whatever `FORMS` says — it is `owner_only` there, answering its owner alone, every
 * launch the owner's own act (others' calls wait as 留言, errands refuse it, friend chats are closed to it).
 */
export function formOf(product: Product, billing: ExternalStanding["billing"]): Form | null {
  const form = FORMS[product]?.[billing] ?? null;
  return billing === "key" && form === "full" && BOUNDS_KEY_LAUNCH[product] !== true ? "owner_only" : form;
}

/** What the connect card may offer (key billing D8): each product of `products` with the billings `FORMS` lists for it, and their forms. */
export interface ExternalOffer {
  product: Product;
  forms: Partial<Record<"subscription" | "key", Form>>;
}
export function externalOffersOf(products: readonly Product[]): ExternalOffer[] {
  return products.flatMap((product) => {
    const forms: ExternalOffer["forms"] = {};
    for (const billing of ["subscription", "key"] as const) {
      const form = formOf(product, billing);
      if (form !== null) forms[billing] = form;
    }
    return Object.keys(forms).length > 0 ? [{ product, forms }] : [];
  });
}
