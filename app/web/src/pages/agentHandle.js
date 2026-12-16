// The account name suggested for a new Agent (AgentForm.jsx, ConnectAgent.jsx, auth/ConnectPage.jsx): apart from the form, so that the page
// that only connects an Agent does not load the whole form.
import { NAME_PART_PATTERN } from "../auth/validation.js";

const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
export const randomPart = () => Array.from({ length: 6 }, () => BASE36[Math.floor(Math.random() * 36)]).join("");

/**
 * The name part suggested for `name` (the account name is `<my handle>.<name part>`): the name itself when it makes one
 * (spaces as "_"), else agent_ + `random`.
 */
export function suggestHandle(name, random) {
  const ascii = name.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return NAME_PART_PATTERN.test(ascii) ? ascii : `agent_${random}`;
}
