import type { Config, SiteModel } from "./config.ts";
import { costsNothing, type Price } from "./metering/prices.ts";
import { takesAudio } from "./models/audio.ts";
import { keyMaySend } from "./providers/interfaces.ts";
import { modelRecipients } from "./recipient-terms.ts";
import { holdShapeOf, pricesFit } from "./site-models.ts";
import { siteKey, siteModelSlot, type WithSiteKeys } from "./site-keys.ts";

export const siteUpstream = (id: string): string => `site:${id}`;
export const siteAudio = (m: SiteModel) => takesAudio({ ...m, upstreamId: siteUpstream(m.id) }, m.tier === "paid");

export function mayTakeOver(a: SiteModel, b: SiteModel): boolean {
  if (a.id === b.id || b.onlyFor || costsNothing(a) !== costsNothing(b) ||
      (a.vision && !b.vision) || (a.pdf && !b.pdf) || (a.tools && !b.tools) || (siteAudio(a) && !siteAudio(b))) return false;
  // A valid tariff for a small model may overflow the same hold on a much larger window.
  if (!pricesFit(holdShapeOf({ ...b, tools: a.tools }), termsOf(a, b))) return false;
  const before = modelRecipients(a.baseUrl, a.model);
  return modelRecipients(b.baseUrl, b.model).every(v =>
    (v.trainsOnApiContent !== "yes" || before.some(p => p.trainsOnApiContent === "yes")) &&
    (v.mayServeOthers !== "no" || before.some(p => p.mayServeOthers === "no")));
}

const cached = (p: Price) => Math.min(p.cachedInputMicroPerToken ?? p.inputMicroPerToken, p.inputMicroPerToken);

export function termsOf(choice: SiteModel, called: SiteModel): Price {
  const { inputMicroPerToken, outputMicroPerToken, cachedInputMicroPerToken } =
    called.inputMicroPerToken <= choice.inputMicroPerToken && called.outputMicroPerToken <= choice.outputMicroPerToken &&
    cached(called) <= cached(choice) ? called : choice;
  return { inputMicroPerToken, outputMicroPerToken, ...(cachedInputMicroPerToken === undefined ? {} : { cachedInputMicroPerToken }) };
}

/** Follow permanent changes only. Nobody inherits another choice's backup, even when that choice is resting. */
export function destination(models: readonly SiteModel[], choice: SiteModel, id: string | undefined): SiteModel | undefined {
  if (!id) return;
  const seen = new Set([choice.id]);
  while (!seen.has(id)) {
    seen.add(id);
    const next = models.find(m => m.id === id);
    if (!next) return;
    if (!next.instead) return mayTakeOver(choice, next) ? next : undefined;
    id = next.instead;
  }
}

export function processors(models: readonly SiteModel[], choice: SiteModel): SiteModel[] {
  const instead = destination(models, choice, choice.instead);
  if (choice.instead) return [instead ?? choice];
  const backup = destination(models, choice, choice.standIn);
  return backup ? [choice, backup] : [choice];
}

type Routing = Pick<Config, "siteModels"> & WithSiteKeys & { siteRest?: { resting(m: SiteModel): unknown } };

/**
 * The origins a site model's key may go to (docs/design/2026-12-16-admin-models-and-services.md, After review — site calls carry
 * `keyOrigins` as people's do): a connection's model, those its key was entered for (stored with it); a deployment's, its address's.
 * Every request of the call is held to them on its final url, so the operator's key never leaves for another host whatever an SDK or a
 * wrapper does to the request.
 */
export const siteKeyOrigins = (site: Pick<SiteModel, "baseUrl" | "keyOrigins">): string[] => (site.keyOrigins !== undefined ? [...site.keyOrigins] : [new URL(site.baseUrl).origin]);

export function answering(config: Routing, id: string): SiteModel | undefined {
  const choice = config.siteModels.find(m => m.id === id);
  if (!choice) return;
  const [first, backup] = processors(config.siteModels, choice);
  return backup && config.siteRest?.resting(choice) && !config.siteRest.resting(backup) &&
    siteKey(config, siteModelSlot(backup)) !== null && keyMaySend(backup.baseUrl, siteKeyOrigins(backup)) ? backup : first;
}
