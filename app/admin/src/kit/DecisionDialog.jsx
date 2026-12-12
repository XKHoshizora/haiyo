import { CommandDialog } from "./CommandDialog.jsx";
import { REASONS } from "./copy.js";

/**
 * Account and report decisions (app/service/src/admin/commands/{people,reports}): only 测试 or 其他, with an optional case reference.
 * Each decision asks for a fresh password and code, the ordinary ones too (restoring an account or an Agent, dismissing a report,
 * recording access to its material): the service refuses every one of them without it (app/service/src/admin/registry.ts `proof`).
 * The danger decides only the button's colour.
 */
const reasons = REASONS.filter((r) => r.value === "other" || r.value === "test");

export function DecisionDialog(props) {
  return <CommandDialog {...props} reasons={reasons} initialValues={{ reasonCategory: "other" }} requireProof />;
}
