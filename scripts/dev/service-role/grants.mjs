// What the running service's own database role may do (docs/design/2026-12-23-smaller-db-role.md): every table it may use, and the few
// records it may add to but never rewrite or empty. A proof's list for now; nothing the site runs reads it.

/** Written by migrations alone. The service reads them (`pgmigrations`: accounts/others-routes.ts, the day a notice came in). */
export const READ_ONLY = ["pgmigrations", "admin_ledger_cutover"];

/**
 * Records of what happened: added to and read. No code of the service changes or removes a row of one (the proof's first list says so
 * again on every run): what operators did and each day's witness of it, the points ledger, what each reply cost, who was erased and
 * which names are nobody's again, and every version of 模型与功能.
 */
export const APPEND_ONLY = ["admin_audit", "admin_checkpoints", "balance_ledger", "usage_records", "erasures", "erased_handles", "site_versions"];

/** Rows the service changes and must never remove: an operator's commands and their receipts, the operators, each role's ceiling. */
export const NEVER_DELETED = ["admin_operations", "operators", "role_day_ceilings"];

export const SCHEMAS = ["public", "operator_auth"];

const quoted = (name) => `"${name.replace(/"/g, '""')}"`;
const all = (names) => names.map((t) => `public.${quoted(t)}`).join(", ");

/**
 * The statements that give `role` exactly this, from whatever it had: run again after every migration, so that a new table is usable
 * the moment it exists and a table added to a list above is closed at the next deploy.
 */
export function grantStatements(role) {
  const r = quoted(role);
  const schemas = SCHEMAS.map(quoted).join(", ");
  return [
    `revoke create on schema ${schemas} from public, ${r}`,
    `revoke all on all tables in schema ${schemas} from ${r}`,
    `revoke all on all sequences in schema ${schemas} from ${r}`,
    `grant usage on schema ${schemas} to ${r}`,
    `grant select, insert, update, delete on all tables in schema ${schemas} to ${r}`,
    // `usage` is nextval; `update` would be setval, which could make the audit's ids run backwards.
    `grant usage, select on all sequences in schema ${schemas} to ${r}`,
    `revoke insert, update, delete on ${all(READ_ONLY)} from ${r}`,
    `revoke update, delete on ${all(APPEND_ONLY)} from ${r}`,
    `revoke delete on ${all(NEVER_DELETED)} from ${r}`,
  ];
}
