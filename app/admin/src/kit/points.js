/**
 * Points as the service writes them (app/service/src/accounts/store.ts `formatPoints`: decimal, at most 6 decimals, no trailing zero),
 * worked in exact micro-points (BigInt) so a preview never rounds.
 */
const MICRO = 1_000_000n;

/** §3: what an amount the dialog sends may look like (the service checks the same: above 0, at most 6 decimals, no sign). */
export const POINTS = /^[0-9]{1,12}(?:\.[0-9]{1,6})?$/;

/** Exact micro-points of a written amount (an optional `-`), or null when it is not one. */
export function toMicro(points) {
  const m = /^(-?)([0-9]{1,19})(?:\.([0-9]{1,6}))?$/.exec(String(points ?? "").trim());
  if (!m) return null;
  const micro = BigInt(m[2]) * MICRO + BigInt((m[3] ?? "").padEnd(6, "0"));
  return m[1] === "-" ? -micro : micro;
}

/** A positive amount the operator typed, or null (§3 「点数要大于 0，最多 6 位小数」). */
export function positiveMicro(points) {
  const s = String(points ?? "").trim();
  if (!POINTS.test(s)) return null;
  const micro = toMicro(s);
  return micro !== null && micro > 0n ? micro : null;
}

export function formatPoints(micro) {
  const abs = micro < 0n ? -micro : micro;
  const fraction = (abs % MICRO).toString().padStart(6, "0").replace(/0+$/, "");
  return `${micro < 0n ? "-" : ""}${abs / MICRO}${fraction === "" ? "" : `.${fraction}`}`;
}

/** A ledger amount with its sign (`+500`, `-30`). */
export const signed = (points) => (String(points).startsWith("-") ? String(points) : `+${points}`);
