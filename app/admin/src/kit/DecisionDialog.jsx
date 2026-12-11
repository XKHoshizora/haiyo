import { CommandDialog } from "./CommandDialog.jsx";
import { REASONS } from "./copy.js";

/**
 * Account and report decisions (app/service/src/admin/commands/{people,reports}): only 测试 or 其他, with an optional case reference.
 * The desk asks for a fresh password and code for each decision, even where the dispatcher would accept an ordinary command
 * (restoring an account, dismissing a report or recording access to its material). The danger still decides the button's colour.
 */
const reasons = REASONS.filter((r) => r.value === "other" || r.value === "test");

export function DecisionDialog(props) {
  return <CommandDialog {...props} reasons={reasons} initialValues={{ reasonCategory: "other" }} requireProof />;
}
