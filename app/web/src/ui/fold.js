/**
 * What a list that may be long shows: its first `n`, until `all` is asked for. One more than `n` is no reason to fold: the button that brings
 * the rest would take its place.
 */
export const folded = (list, n, all) => (all || list.length <= n + 1 ? list : list.slice(0, n));
