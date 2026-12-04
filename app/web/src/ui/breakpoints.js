// The widths the layout changes at (styles.css has the same numbers in its media queries; tests/mobile-styles.test.js checks they agree).
/** At most this wide: one column at a time (the rail stays on the left). */
export const ONE_COLUMN_MAX = 860;
/** At most this wide: a phone (the rail is the tab bar along the bottom). */
export const PHONE_MAX = 640;
/**
 * At most this wide: the Agent form (pages/AgentForm.jsx) is one column — its four setting cards collapsible, closed when it opens, a
 * summary under each title; wider, two columns of cards, always open. 1448 is the form's 960px of content beside the rail (80), the list
 * (352) and the page's padding (56).
 */
export const FORM_ONE_COLUMN_MAX = 1447;
