// What an Agent's rendered text may contain: the allow-list that both sides apply. The worker (markdownPipeline.js)
// rebuilds its tree from it; the main thread (markdownTree.js) checks the tree that comes back against it again before
// React sees anything. Plain data and two small functions, no dependencies: both bundles carry a copy.

/** An absolute http(s) URL without a user name or password as the link's href, or null: the link is then its text. */
export function safeHref(value) {
  if (typeof value !== "string") return null;
  let url;
  try {
    url = new URL(value.trim()); // no base: a relative or protocol-relative URL is not a link here
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url.username || url.password ? null : url.href;
}

/**
 * Bidirectional controls (embeddings, overrides, isolates, marks): removed from an Agent's text before anything shows
 * it, so that nothing it writes can reorder what surrounds it (a link's host note, the page's own text). From the
 * source, and again from every string of the tree made from it (a control can be written as a character reference,
 * which only the parser turns into the character), in the worker and in the main thread's check. Written with escapes:
 * never the invisible characters themselves.
 */
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;
export const withoutBidiControls = (text) => (typeof text === "string" ? text.replace(BIDI_CONTROLS, "") : "");
const BIDI_CONTROL = new RegExp(BIDI_CONTROLS.source);
export const hasBidiControls = (text) => BIDI_CONTROL.test(text);

/** The most characters of a link's text that are shown; a longer one ends with an ellipsis. */
export const LINK_TEXT_MAX = 200;
/** White space and separators of every kind (no-break and wide spaces, line and paragraph separators, line ends). */
const SPACES = /[\s\p{Z}]+/gu;
/**
 * A link's text as it is shown, whoever made it: on one line, without bidirectional controls, every run of white
 * space and separators as one space, trimmed, at most LINK_TEXT_MAX characters (then an ellipsis). Applied by the
 * worker to what it flattens out of a link, and again by the main thread to the text it is given: nothing in a link's
 * text can push its host note away from it. Doing it twice changes nothing.
 */
export function linkTextShown(text) {
  const line = withoutBidiControls(text).replace(SPACES, " ").trim();
  if (line.length <= LINK_TEXT_MAX) return line;
  const characters = Array.from(line.slice(0, 2 * LINK_TEXT_MAX + 2));
  return characters.length > LINK_TEXT_MAX ? `${characters.slice(0, LINK_TEXT_MAX).join("")}…` : line;
}

/** The most one text's tree may have: elements and their depth (beyond: the text is shown plain, with the note). */
export const TREE_ELEMENTS = 3000;
export const TREE_DEPTH = 60;

/** The elements the Markdown pipeline makes, outside KaTeX, and the props each keeps (beyond `className`). */
export const ELEMENTS = new Map(
  Object.entries({
    p: [], h1: [], h2: [], h3: [], h4: [], h5: [], h6: [], ul: [], ol: ["start"], li: [], blockquote: [], hr: [], br: [],
    pre: [], code: [], em: [], strong: [], del: [], sup: [], span: [], section: [],
    table: [], thead: [], tbody: [], tr: [], th: ["align"], td: ["align"], a: ["href"],
  }),
);
/** Classes kept outside KaTeX: the highlighter's, a code block's language, the task-list and footnote ones, ours. */
export const CLASS = /^(hljs[\w-]*|[a-z]+_+|language-[\w#+.-]{1,40}|contains-task-list|task-list-item|footnotes|sr-only|md-plain)$/;
export const ALIGN = new Set(["left", "right", "center"]);

/** KaTeX's own output: its HTML, its MathML and the few SVG shapes it draws (a root, an arrow, a hat). */
export const KATEX_ELEMENTS = new Set([
  "span", "math", "semantics", "annotation", "mrow", "mi", "mn", "mo", "mtext", "mspace", "msup", "msub", "msubsup",
  "mfrac", "msqrt", "mroot", "mover", "munder", "munderover", "mtable", "mtr", "mtd", "mstyle", "mpadded", "mphantom",
  "menclose", "svg", "path", "line",
]);
/** KaTeX's attributes, by their name in the parsed HTML (hast) and as React takes them. */
export const KATEX_PROPS = new Map([
  ["ariaHidden", "aria-hidden"],
  ...[
    "xmlns", "display", "encoding", "mathvariant", "stretchy", "fence", "separator", "minsize", "maxsize", "lspace", "rspace",
    "accent", "accentunder", "mathcolor", "mathbackground", "scriptlevel", "displaystyle", "width", "height", "depth",
    "voffset", "notation", "rowspacing", "rowalign", "columnalign", "columnspacing", "columnlines", "rowlines", "frame",
    "linethickness", "movablelimits", "largeop", "symmetric", "mathsize", "viewBox", "preserveAspectRatio", "d", "x1",
    "y1", "x2", "y2", "strokeWidth",
  ].map((name) => [name, name]),
]);
/** The React names of KaTeX's attributes (the props the main thread accepts inside KaTeX's output). */
export const KATEX_REACT_PROPS = new Set(KATEX_PROPS.values());
/** The CSS properties KaTeX's inline layout uses (React's names); any other declaration is dropped. */
export const KATEX_STYLE = new Set([
  "height", "verticalAlign", "top", "bottom", "left", "right", "position", "width", "minWidth", "margin", "marginLeft",
  "marginRight", "marginTop", "marginBottom", "paddingLeft", "paddingRight", "paddingTop", "paddingBottom", "border",
  "borderWidth", "borderStyle", "borderColor", "borderTopWidth", "borderBottomWidth", "borderRightWidth",
  "borderLeftWidth", "borderRightStyle", "color", "backgroundColor", "textShadow",
]);
/** `position` keeps KaTeX inside its box: never fixed or sticky. */
export const POSITIONS = new Set(["relative", "absolute"]);
/** A style value that could fetch or run something, or leave its declaration: dropped (KaTeX's own never does). */
export const UNSAFE_STYLE = /url\s*\(|image|expression|@|\\|src\s*\(|[;:"'<>{}/*!]/i;
/** What a KaTeX style value is made of (lengths, colours, keywords). */
export const STYLE_VALUE = /^[-\w.%#, ()]{1,100}$/;
/** Whether a declaration of KaTeX's inline layout may be kept (React's property name, its value). */
export const styleAllowed = (name, value) =>
  KATEX_STYLE.has(name) && typeof value === "string" && STYLE_VALUE.test(value) && !UNSAFE_STYLE.test(value) && (name !== "position" || POSITIONS.has(value));
/** A class name in KaTeX's output (its own are short words and dashes). */
export const KATEX_CLASS = /^[A-Za-z][\w-]{0,40}$/;
export const isKatexRootClass = (name) => name === "katex" || name === "katex-display" || name === "katex-error";

/**
 * The classes the app's own stylesheets (styles.css, styles/album.css, styles/staging.css, styles/display-cards.css, styles/chart.css, styles/timers.css, styles/forward.css, styles/find.css) style: one in KaTeX's output would take the app's look (KaTeX's
 * `\tag` made a `tag`). Dropped there. tests/markdown.test.jsx checks this list against those stylesheets.
 */
export const APP_CLASSES = new Set(
  `active agent-detail ams-trigger app appellation-rows apply-box approvals attachment-image auth-card auth-foot auth-form auth-head auth-page auth-submit avatar
  avatar-adjust avatar-dot avatar-editor avatar-fallback avatar-frame avatar-img avatar-stage avatar-stage-note avatar-stage-picture avatar-zoom back badge blocker blocks-rows boxed brand-mark brand-name btn btn-danger cite
  btn-primary btn-sm btn-text bubble card card-actions card-head card-title chat chat-head chat-head-actions chat-search
  chat-title check checks compact composer composer-hint composer-input composer-resize composer-row composer-tools
  current group-notice group-notice-open notice-words foot-first taken-out notify-line notify-bar toast-undo toast-waiting leave-choices desk-line device-rows device-static disc-actions disc-bar disc-text document-address document-label document-preview
  document-tools done dots dropping emoji-grid emoji-heading emoji-picker emoji-tabs empty-main exp-block exp-candidate
  exp-footer exp-meta exp-new eyebrow failed field field-error field-hint field-label field-msg file-card first-read flash footnotes
  form-actions form-first form-later form-more net-line password-input form-status agent-form form-columns form-col form-card form-card-title form-card-icon form-card-sub form-card-head
  gist-back gist-band gist-divider gist-fold gist-leaving gist-rail gist-words
  form-card-toggle form-card-chevron form-card-body form-card-label form-card-summary form-note switch-row form-bar group-avatar group-picture grow head-actions head-dot head-model human-input icon-btn identity-line info-lines inline interfaces-summary interfaces-toggle kv kv-row lab-logo lead
  list-col list-head list-note list-title lookup-rows lookup-words main-col md md-code md-copy md-grow md-host md-link md-note md-plain md-table md-text
  member-actions member-body member-open member-rows member-grid member-tile member-list member-tools members-head my-agents-here tile-face tile-name tile-act people-rows ask-friend request-note contact-main contact-go contact-quiet quiet-action quiet-danger start-here start-line start-actions in-list row-skeleton rows-skeleton sk-face sk-lines mention-copied mention-empty mention-heading mention-picker mention-shown menu menu-anchor messages mine
  mini-kv modal modal-backdrop modal-body modal-foot modal-head modal-steady modal-wide model-panel msg msg-action msg-again msg-copy msg-divider msg-foot msg-lookups msg-main msg-meta msg-offers msg-time msg-via msg-via-name msg-via-row
  msg-system muted my-qr my-qr-code n2 n3 n4 notice notice-actions notice-body notice-ok notice-pause notice-sub notice-warn only-mobile
  order-list owner pad page page-body persona-card pick-words picture-again pills plain-list profile-head proposal-persona proposal-about proposal-about-edit proposal-about-row proposal-not-kept quick-bar radio-cards rail
  rail-bottom rail-icon rail-item rail-me rail-nav readonly reason receipt rel-rows remark-real remark-rows reply-chip reply-points row row-account row-actions row-body
  row-name row-note row-preview hit-sender row-sub row-top rows rows-empty rows-label rows-note rows-setting run-status screen screen-bar screen-body screen-human search send
  settings-me share-items side side-body side-col side-head side-hero side-list slim social-checklist spacer sr-only stack-actions steps
  sync-added sync-failed sync-name sync-others sync-rows sync-tags sync-tools table-preview table-preview-scroll wide-table cell-num doc-preview doc-preview-title
  chart-preview chart-name chart-number chart-mark chart-share chart-track chart-ring chart-swatch chart-line chart-ends chart-plot chart-zero chart-axis chart-points
  display-card display-note rating-list rating-row rating-track layer-list layer-row layer-box layer-chips
  tag tag-agent tag-muted tag-ok tag-pending tag-row tag-solid tag-warn task-controls task-list-item text-link text-size-sample theirs thinking
  thinking-text toast toast-region typed up upload-progress used-notes vis-banner
  memory-card memory-chip memory-detail memory-foot memory-hint memory-lines memory-merged memory-not-kept memory-orphan msg-memory
  msg-whisper whisper whisper-head whisper-text whisper-actions whisper-done whisper-dot watch-dot whisper-hits whisper-hit whisper-hit-meta whisper-hit-text whisper-hit-more folded
  whisper-folded whisper-summary whisper-top whisper-fold whisper-failed whisper-open
  memory-permits memory-said memory-room memory-head memory-add memory-add-line memory-add-vault memory-rows memory-row memory-body memory-text memory-source memory-actions memory-open memory-stale memory-switches memory-catch-up memory-vault
  model-brand model-select model-select-thumb model-select-manage model-legend ams ams-popup ams-multi ams-side ams-slider ams-sheet
  ams-grid ams-rail ams-tab ams-pane ams-dot ams-pill ams-list ams-row ams-search ams-icon ams-text ams-small ams-summary ams-ends ams-track ams-fill ams-thumb ams-ticks
  ams-badge ams-current ams-empty ams-head ams-note ams-sheet-header ams-sheet-provider
  model-chevron model-scrim
  model-check model-reason model-marks model-marks-row model-mark model-mark-ability model-mark-icon model-mark-text model-mark-free model-mark-none model-mark-paid model-price-word model-more tools-unknown level-checks level-boxes side-model
  select-trigger select-label select-pop select-list select-option
  handle-input handle-prefix
  image-open file-icon file-icon-document file-icon-code file-icon-image file-icon-pdf file-icon-spreadsheet file-icon-slides file-icon-archive file-icon-audio file-icon-video file-icon-other
  file-card-text file-card-link file-name file-name-head file-name-tail
  viewer viewer-bar viewer-meta viewer-name viewer-count viewer-actions viewer-btn viewer-original-btn viewer-stage viewer-img viewer-state viewer-spinner
  viewer-nav viewer-prev viewer-next viewer-who btn-save bubble-menu bubble-menu-note
  connect-cloud connect-command connect-digits connect-owner-chat connect-which composer-field composer-field-off composer-mirror mention mention-agent mention-self mention-gone mention-card mention-card-body mention-card-name mention-card-handle mention-chip
  cite-web cite-link web-sources web-source-n web-source-title web-source-host web-sources-more sources-toggle sources-block proposal-card choice-card errand-question md-link-plain said-link quiet row-chevron row-more danger-row auth-stack chat-sub head-counts head-count head-counts-sep attachment-media attachment-audio attachment-video media-frame media-meta media-name media-save file-card-meta
  auth-legal check-field legal-page legal-top legal-brand legal-lang legal-doc legal-version legal-todo legal-nav
  help-lines help-region help-line help-number help-source
  album album-grid album-cell album-files msg-coverage msg-picture-note
  picture-wait picture-frame picture-loader picture-stage picture-sources typing-status typing-host typing-indicator typing-wave ati-root typing-after ail ail-frame ail-fail ail-retry
  timers-row timers-page timers-new timers-empty timer-cards timer-card timer-card-body timer-card-foot timer-words timer-when timer-when-fields timer-wrong timer-place timer-form timer-picks
  timer-lines timer-line timer-what timer-ended timer-acts timer-change
  find-presses find-name find-month find-grid find-tile find-foot find-files find-file-head find-cal find-cal-head find-cal-failed search-hits
  staging-chips staging-chip staging-thumb staging-icon staging-text staging-name staging-state staging-progress staging-retry staging-remove
  diagram diagram-file diagram-open diagram-tools diagram-name diagram-note diagram-stage
  record-card record-title record-count record-lines record-line record-head forward-what forward-note forward-missed msg-pick picking select-bar select-said composer-place
  first-new first-new-down first-new-round pinned row-draft side-choices`.split(/\s+/),
);
