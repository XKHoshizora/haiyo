// Mermaid in the web client: its library (MIT) is loaded the first time a message has a Mermaid block to draw — `import("mermaid")`,
// chunks of its own, so a page without diagrams never fetches it — and its drawings are SVG text, handed to ui/DiagramBlock.jsx, which
// shows them as any picture made from source: an <img> of a blob, never markup in the page.
//
// How it is set up (MERMAID_CONFIG), and why:
//   - `securityLevel: "strict"`: Mermaid's own strictest level that still returns a drawing — labels and the drawing are cleaned by its
//     DOMPurify, click handlers and links in a diagram do nothing. (Its "sandbox" level returns an <iframe>, which is not a picture.)
//   - `htmlLabels: false`: labels are SVG text, not HTML inside <foreignObject>, which some browsers do not draw inside an <img> at all;
//     journeys and timelines, which put their text in <foreignObject> by their own setting, are told `textPlacement: "tspan"` too. And
//     `htmlLabels` is one of the `secure` keys, so a diagram's own `%%{init}%%` cannot turn it back on (nor the level, nor the limits).
//   - `startOnLoad: false`: Mermaid never looks for diagrams in the page; it draws what it is given, here.
//   - The base theme receives the page's resolved colour tokens, so the SVG also works outside the document.
//   - The app's own fonts, which are the system's (no web font: a picture cannot load one, and the text is measured as it is drawn).
//   - `layout: "dagre"`: Mermaid 12's default is ELK, about 1.5 MB more to download for the first flowchart; dagre is the layout it has
//     always had (a diagram may still ask for ELK itself).
//   - `suppressErrorRendering`: a diagram that does not parse throws, rather than drawing Mermaid's error picture.
//
// What it costs, bounded: Mermaid draws by measuring its text in the page, on the page's own thread, and a drawing once started cannot
// be interrupted. So the source is bounded (MERMAID_MAX_CHARS, MERMAID_MAX_EDGES), one diagram is drawn at a time with a turn of the
// page's own work between two, and a drawing that has not finished in MERMAID_TIMEOUT_MS is given up (its picture, if it ever comes, is
// not shown: the block stays code). The time limit can only end a wait between Mermaid's own asynchronous steps; the size bounds are
// what bound a step. Each result — the picture, or that it failed — is kept by its source and theme (MERMAID_KEPT), so a text shown
// again is not drawn again, and one that failed is not tried again. A chunk of Mermaid's that did not come is no failure of the drawing
// (MERMAID_LOST): it is not kept, and the block asks again when the connection is back.
//
// Where it draws: Mermaid measures and draws in an element of the page and takes the SVG text from it, then removes what it drew. Here
// that element is a stage of its own (`.diagram-stage`: off-screen and hidden — so out of reach of the pointer, the focus and a screen
// reader), made while diagrams are being drawn and removed after. What Mermaid draws there is its strict output; the page's
// Content-Security-Policy (`script-src 'self'`) would stop any inline handler in it as well. Nothing of it is ever shown from there. A
// diagram that would make Mermaid fetch a picture while it draws there is not drawn (`fetchesWhileDrawing`).
import { MERMAID_MAX_CHARS, mermaidPicture } from "./diagramSource.js";
import { isChunkLoadError, optionalChunk } from "../staleChunk.js";

/** A drawing given up after this long, in milliseconds. */
export const MERMAID_TIMEOUT_MS = 4000;
/** The most edges a flowchart may have (Mermaid's own limit; its default is 500). */
export const MERMAID_MAX_EDGES = 200;
/** Results kept: entries, and the characters of their SVG in all. */
const MERMAID_KEPT = 40;
const KEPT_CHARS = 4_000_000;

/** The app's text font (styles.css `:root`): system fonts, the same in the page where Mermaid measures and in the picture. */
const FONT = '"PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif';

/** A blob image has no access to the page's CSS. Resolve the active theme once, when Mermaid is configured. */
export function diagramTheme(theme, read) {
  const darkMode = theme === "dark";
  const ink = read("--ink");
  // A document without the app stylesheet (for example the parser tests) still has Mermaid's base theme.
  if (!ink) return { themeVariables: { darkMode } };
  const card = read("--display-card");
  const surface = read("--surface-solid");
  const border = read("--line-strong");
  const accent = read("--purple-text");
  const soft = read("--purple-soft");
  const line = read("--ink-3");
  const ok = read("--ok-bg");
  const warn = read("--warn-bg");
  const note = read("--todo-bg");
  return {
    themeVariables: {
      darkMode, background: surface, fontFamily: FONT, useGradient: false, dropShadow: "none",
      primaryColor: card, primaryTextColor: ink, primaryBorderColor: border,
      secondaryColor: soft, secondaryTextColor: ink, secondaryBorderColor: accent,
      tertiaryColor: surface, tertiaryTextColor: ink, tertiaryBorderColor: border,
      lineColor: line, arrowheadColor: line, textColor: ink, titleColor: ink, edgeLabelBackground: surface,
      actorLineColor: line, signalColor: line, signalTextColor: ink, sequenceNumberColor: surface,
      noteBkgColor: note, noteTextColor: ink, noteBorderColor: border, activationBorderColor: accent,
      sectionBkgColor: card, sectionBkgColor2: card, altSectionBkgColor: surface, excludeBkgColor: surface,
      taskBkgColor: soft, taskBorderColor: accent, activeTaskBkgColor: read("--pending-bg"), activeTaskBorderColor: accent,
      doneTaskBkgColor: ok, doneTaskBorderColor: read("--ok"), critBkgColor: warn, critBorderColor: read("--warn"),
      taskTextColor: ink, taskTextDarkColor: ink, taskTextLightColor: ink, taskTextOutsideColor: ink, taskTextClickableColor: ink,
      gridColor: border, todayLineColor: read("--danger"), vertLineColor: accent, classText: ink,
      pie1: read("--bubble-mine"), pie2: ok, pie3: warn, pie4: note, pie5: read("--doc-label"), pie6: read("--screen-bar"),
      pie7: read("--pending-bg"), pie8: read("--avatar-bg"), pie9: read("--page-bg"), pie10: card, pie11: surface, pie12: soft,
      pieOpacity: "1", pieStrokeColor: surface, pieOuterStrokeColor: border,
      pieSectionTextColor: ink, pieLegendTextColor: ink, pieTitleTextColor: ink,
    },
    themeCSS: `
      .node rect.label-container, rect.actor, rect.note { rx: 10px; ry: 10px; }
      [data-look].node polygon { fill: ${soft}; stroke: ${accent}; stroke-linejoin: round; }
      .edgeLabel rect { opacity: 1; }
      .edgeLabel text { paint-order: stroke; stroke: ${surface}; stroke-width: 5px; stroke-linejoin: round; }
      .grid .tick line { stroke: ${border}; }
      .node[id*="-classId-"] .outer-path { clip-path: inset(0 round 8px) fill-box; }
      .task { rx: 5px; ry: 5px; }
    `,
  };
}

/** Mermaid's settings for the page's theme ("light" or "dark"); see the top of this file. */
export function mermaidConfig(theme) {
  const style = typeof document === "undefined" ? null : getComputedStyle(document.documentElement);
  return {
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    ...diagramTheme(theme, (name) => style?.getPropertyValue(name).trim()),
    htmlLabels: false,
    fontFamily: FONT,
    layout: "dagre",
    maxTextSize: MERMAID_MAX_CHARS,
    maxEdges: MERMAID_MAX_EDGES,
    suppressErrorRendering: true,
    logLevel: "fatal",
    secure: ["secure", "securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges", "htmlLabels"],
    journey: { textPlacement: "tspan" },
    timeline: { textPlacement: "tspan" },
  };
}

/** What a source that is not drawn comes to. */
export const MERMAID_FAILED = Object.freeze({ failed: true });
/** The same for now: what it is drawn with did not come. */
export const MERMAID_LOST = Object.freeze({ failed: true });
const TIMED_OUT = Symbol("timed out");

const importMermaid = () => import("mermaid");
let load = importMermaid;
/** Mermaid's module, once asked for (a load that failed is forgotten, and asked for again with the next drawing). */
let library = null;
/** The theme Mermaid was last set up for. */
let configured = null;
/** Results by `theme\nsource` (the oldest first), their SVG's characters, and the drawings asked for and not done. */
const results = new Map();
let keptChars = 0;
const pending = new Map();
let queue = Promise.resolve();
let drawn = 0;
let stage = null;

/** Replaces how Mermaid is loaded (tests: a stand-in) and forgets everything drawn; nothing: the real import again. */
export function setMermaidImport(next) {
  load = next ?? importMermaid;
  library = null;
  configured = null;
  results.clear();
  keptChars = 0;
  pending.clear();
  queue = Promise.resolve();
  stage?.remove();
  stage = null;
}

const keyOf = (source, theme) => `${theme}\n${source}`;

function keep(key, result) {
  const chars = result.svg?.length ?? 0;
  results.delete(key);
  results.set(key, result);
  keptChars += chars;
  while (results.size > MERMAID_KEPT || keptChars > KEPT_CHARS) {
    const [oldest, value] = results.entries().next().value;
    results.delete(oldest);
    keptChars -= value.svg?.length ?? 0;
  }
}

/** What is known of a source now: its picture `{ svg, width, height }`, MERMAID_FAILED, or null (not drawn yet). */
export function peekMermaid(source, theme) {
  return results.get(keyOf(source, theme)) ?? null;
}

function stageNow() {
  if (!stage?.isConnected) {
    stage = document.createElement("div");
    stage.className = "diagram-stage";
    stage.setAttribute("aria-hidden", "true");
    document.body.append(stage);
  }
  return stage;
}

/** The values of a Map, or of a plain object (what a diagram's lists are). */
const valuesOf = (list) => (list instanceof Map ? [...list.values()] : list && typeof list === "object" ? Object.values(list) : []);

/**
 * Whether a parsed diagram names a picture that Mermaid would fetch while it draws, in the page: a flowchart node's `img` (Mermaid
 * loads it to measure it) and a sequence actor's `icon` (an <image> in what it draws). Such a diagram is not drawn: a message never
 * makes the reader's browser fetch anything (the page's Content-Security-Policy would allow this site's own addresses, and data: and
 * blob:). Read from Mermaid's own parse of the diagram, not from its text. These are the only two in Mermaid 12.4.1 (its icons are
 * named, from packs registered by the page: none here).
 */
export function fetchesWhileDrawing(diagram) {
  const db = diagram?.db;
  if (valuesOf(db?.getVertices?.()).some((vertex) => vertex?.img)) return true;
  return valuesOf(db?.getActors?.()).some((actor) => actor?.properties?.icon);
}

/** One drawing: Mermaid's SVG as a picture's file, MERMAID_FAILED or MERMAID_LOST. Never throws. */
async function drawOne(source, theme) {
  // (A turn of the page's own work before each drawing: several diagrams never make one long task.)
  await new Promise((resolve) => setTimeout(resolve, 0));
  try {
    // (All of it, not the library alone: Mermaid loads what a kind of diagram needs when one is drawn.)
    return await optionalChunk(() => draw(source, theme));
  } catch {
    return MERMAID_LOST;
  }
}
/** The same; throws where a chunk did not come, and only there. */
async function draw(source, theme) {
  let timer;
  try {
    library ??= load().then((module) => module.default ?? module);
    const mermaid = await library.catch((error) => {
      library = null;
      throw error;
    });
    if (configured !== theme) {
      mermaid.initialize(mermaidConfig(theme));
      configured = theme;
    }
    drawn += 1;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), MERMAID_TIMEOUT_MS);
    });
    // (Parsed first, to see what it would fetch; a Mermaid without this parse draws nothing here: fails closed.)
    const parsed = await Promise.race([mermaid.mermaidAPI.getDiagramFromText(source), timeout]);
    if (parsed === TIMED_OUT || fetchesWhileDrawing(parsed)) return MERMAID_FAILED;
    const result = await Promise.race([mermaid.render(`haiyo-diagram-${drawn}`, source, stageNow()), timeout]);
    if (result === TIMED_OUT) return MERMAID_FAILED;
    return mermaidPicture(result?.svg) ?? MERMAID_FAILED;
  } catch (error) {
    if (isChunkLoadError(error)) throw error;
    return MERMAID_FAILED;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Draws a Mermaid source for the page's theme ("light" or "dark"): resolves with its picture `{ svg, width, height }`, MERMAID_FAILED
 * (empty, over the bounds, not Mermaid, failed or too slow) or MERMAID_LOST. One at a time, in the order asked; the same source asked twice
 * is drawn once.
 */
export function renderMermaid(source, theme) {
  if (typeof source !== "string" || source.trim() === "" || source.length > MERMAID_MAX_CHARS) return Promise.resolve(MERMAID_FAILED);
  const key = keyOf(source, theme);
  const known = results.get(key);
  if (known) return Promise.resolve(known);
  if (pending.has(key)) return pending.get(key);
  const job = queue.then(() => drawOne(source, theme)).then((result) => {
    pending.delete(key);
    if (result !== MERMAID_LOST) keep(key, result);
    if (pending.size === 0) {
      stage?.remove();
      stage = null;
    }
    return result;
  });
  queue = job;
  pending.set(key, job);
  return job;
}
