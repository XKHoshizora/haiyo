// 备注名 (docs/design/2026-12-09-remark-names.md): my own private name for someone else — another person, or another person's Agent. The
// service names it to me alone, as `remark` beside their own `displayName` (app/service/src/principals/remarks.ts); nobody else is ever
// told it. This file is the one place the web decides which of the two I am shown (`shownName`); what goes out to anyone else — the text of
// a mention I pick, a request — always takes `displayName`.

/** Its label on a card, and what the card says while there is none. */
export const REMARK_LABEL = "备注名";
export const REMARK_UNSET = "未设置";
/** The most characters (code points) one has: the service's `REMARK_MAX`. */
export const REMARK_MAX = 30;
/** The line under a 备注名 on a card: their own name, so it stays findable. */
export const realNameLine = (name) => `昵称：${name}`;

/** My 备注名 for `p` (a principal entry, a card or a row the service answered), or null when I gave none. */
export const remarkOf = (p) => (p && typeof p.remark === "string" && p.remark !== "" ? p.remark : null);

/**
 * THE name I am shown for a principal — an entry of the data layer (`personView`, `othersAgentView`), a card or a search row as the service
 * answered it: my 备注名 for them when I gave one, else their own name (`displayName`; an entry's `name` when it has none). Every place a
 * name is drawn takes it from here, directly or through an entry's `name` (data/viewmodel.js), so `name` and `shownName` agree.
 */
export function shownName(p) {
  if (!p) return "";
  return remarkOf(p) ?? (p.displayName || p.name || "");
}

/**
 * The name everyone else reads for them: their own, or their account name while they have none. Never my 备注名 (an entry's `name` may be it):
 * for words that leave my screen.
 */
export const ownName = (p) => p.displayName || (remarkOf(p) === null && p.name) || String(p.handle ?? "").replace(/^@/, "");
