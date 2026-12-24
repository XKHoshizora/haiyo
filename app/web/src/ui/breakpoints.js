// The widths the layout changes at (styles.css has the same numbers in its media queries; tests/mobile-styles.test.js checks they agree).
/** At most this wide: one column at a time (the rail stays on the left) — a phone; the Agent form's setting cards collapse here only. */
export const ONE_COLUMN_MAX = 860;
/** At most this wide: a chat's panel (会话资料, a group's 群资料) lies over the chat; wider, it stands beside it (at 1100 the chat keeps 320px, a small phone's width). */
export const SIDE_OVER_MAX = 1099;
/** At most this wide: a phone (the rail is the tab bar along the bottom). */
export const PHONE_MAX = 640;
