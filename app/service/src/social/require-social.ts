import { notFound } from "../errors.ts";

/** Check the switch only after checking the session and terms. */
export function requireSocial(config: { social: { enabled: boolean } }): void {
  if (!config.social.enabled) throw notFound();
}
