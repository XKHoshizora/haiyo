import { CommandDialog } from "./CommandDialog.jsx";
import { REASONS } from "./copy.js";

/**
 * Account and report decisions (app/service/src/admin/commands/{people,reports}): only 测试 or 其他, with an optional case reference.
 * The danger sets the submit button's colour.
 */
const reasons = REASONS.filter((r) => r.value === "other" || r.value === "test");

export function DecisionDialog(props) {
  return <CommandDialog {...props} reasons={reasons} initialValues={{ reasonCategory: "other" }} />;
}
