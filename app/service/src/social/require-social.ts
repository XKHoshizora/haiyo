import { notFound } from "../errors.ts";

interface Switch {
  social: { enabled: boolean };
}

/** Whether Agent social is on here: what its routes ask, and the file of a person's own data (src/mydata/). */
export const socialIsOn = (config: Switch): boolean => config.social.enabled;

/** Check the switch only after checking the session and terms. */
export function requireSocial(config: Switch): void {
  if (!socialIsOn(config)) throw notFound();
}
