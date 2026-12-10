// Compile-time only (`npm run typecheck`): the connector's own copies of the wire's shapes (src/protocol/frames.ts, pairing.ts) held to THE
// CONTRACTS (app/service/src/agents/external/contracts.ts) and view.ts's `Envelope`. A contract changed there fails here.
import type {
  CancelReason as SiteCancelReason,
  CheckFailure,
  LaunchBilling as SiteLaunchBilling,
  LaunchReport as SiteLaunchReport,
  PairClaim,
  PairState as SitePairState,
  RunMcp as SiteRunMcp,
  RunOfferFrame,
} from "../../service/src/agents/external/contracts.ts";
import type { FailCode, LaunchReport } from "../src/products/product.ts";
import type { Envelope as SiteEnvelope } from "../../service/src/agents/external/view.ts";
import type { CancelReason, Envelope, LaunchBilling, RunMcp, RunOffer } from "../src/protocol/frames.ts";
import type { Claim, PairState } from "../src/protocol/pairing.ts";

type Assert<T extends true> = T;
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export type RunMcpIsTheContract = Assert<Same<RunMcp, SiteRunMcp>>;
export type CancelReasonIsTheContract = Assert<Same<CancelReason, SiteCancelReason>>;
/**
 * Every state the site answers is one this connector reads (connector-several-products §2: `confirmed` names the product the site bound —
 * one of the site's products; this connector reads any name, and reads a site that names none as Claude Code), and nothing else.
 */
export type PairStateReads = Assert<SitePairState extends PairState ? true : false>;
export type PairStatesAreTheContract = Assert<Same<PairState["state"], SitePairState["state"]>>;
export type ConfirmedNamesTheProduct = Assert<Extract<SitePairState, { state: "confirmed" }>["product"] extends NonNullable<Extract<PairState, { state: "confirmed" }>["product"]> ? true : false>;
/** Every envelope the site renders is one this connector reads. */
export type EnvelopeReads = Assert<SiteEnvelope extends Envelope ? true : false>;
/** Every offer the hub sends (with its envelope and tools) is one this connector reads. */
export type OfferReads = Assert<RunOfferFrame extends RunOffer ? true : false>;
/** A claim this connector sends is one the site accepts: the same fields; its OS one of the site's. */
export type ClaimFields = Assert<Same<keyof Claim, keyof PairClaim>>;
export type ClaimOs = Assert<Claim["os"] extends PairClaim["os"] ? true : false>;
/** (EXT-3) The connector's two routes are the site's constant paths (the code travels in their bodies). */
type Site = typeof import("../../service/src/agents/external/contracts.ts");
type Here = typeof import("../src/protocol/pairing.ts");
export type PairPathIsTheContract = Assert<Same<Here["CONNECTOR_PAIR_PATH"], Site["CONNECTOR_PAIR_PATH"]>>;
export type StatusPathIsTheContract = Assert<Same<Here["CONNECTOR_STATUS_PATH"], Site["CONNECTOR_STATUS_PATH"]>>;
/** Key billing: who may pay is the site's three values; what a launch reports is what the site reads; every kept failure is one this sends. */
export type LaunchBillingIsTheContract = Assert<Same<LaunchBilling, SiteLaunchBilling>>;
export type LaunchReportReads = Assert<LaunchReport extends SiteLaunchReport ? true : false>;
export type KeptFailuresAreSent = Assert<CheckFailure extends FailCode ? true : false>;
