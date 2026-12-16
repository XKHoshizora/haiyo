/**
 * The back office's permissions and role presets (docs/design/2026-12-07-admin-foundation.md §2d). One permission per consequence; a
 * command (A3) declares exactly one. Roles are presets in code, never edited in the database: only 所有者 (`owner`) is enabled in the first
 * release — 客服, 审核, 财务 and 只读 get their sets with operator management (§4.4), and until then hold none.
 */
export const PERMISSIONS = [
  "people.read",
  "people.disable",
  "points.grant",
  "points.takeBack",
  "points.reverse",
  "invites.manage",
  "reports.read",
  "reports.material",
  "agents.moderate",
  "errands.end",
  "tiers.set",
  "audit.read",
  "site.incident",
  "operators.manage",
  // 外部服务 (docs/design/2026-12-09-admin-external-services.md): the site's keys for outside services — set, clear, test, and the page's list.
  "site.secrets",
  // 站点模型 (docs/design/2026-12-10-admin-site-models-and-prices.md): a site model's name, 免费/付费, prices and shelf — change, restore, and the page's list.
  "site.models",
  // 每日额度 (docs/design/2026-12-16-free-allowance.md §4): the free points a day, others' daily part, memory's daily amount and the
  // search and picture prices — change, take back or restore, and the page's list. The owner's alone.
  "site.numbers",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/** The roles `operators.role` may hold (migration 091's check names the same five). */
export const ROLES = ["owner", "support", "moderator", "finance", "readonly"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  owner: PERMISSIONS,
  support: [],
  moderator: [],
  finance: [],
  readonly: [],
};

export function can(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}
