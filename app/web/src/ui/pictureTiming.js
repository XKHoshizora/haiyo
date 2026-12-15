// When the waiting box of a picture being drawn shows, what its line says when, and whether the picture that lands in its place develops
// in it (pictures in chat; ui/PictureWait.jsx, ui/AiImageLoader.jsx, pages/AgentChatBits.jsx). Pure.
import { thumbMaxWidth, thumbSize } from "./thumbSize.js";

/**
 * The picture's size as the service asks for it by default (service config.ts `IMAGES.model.size`, 1024x1024): the waiting box's shape
 * when the site does not say its size (an older service). The site says it (`GET /api/models` `pictureSize`: the size every picture is
 * asked for), and the box takes that shape from its first frame. An engine may still answer with a size of its own choosing, one picture
 * landscape and the next portrait (measured on the acceptance site, 2026-12-08: asked 1024x1024, sent 1536x1024 then 1199x1312), so the
 * picture's shape is known only once it is decoded: the box then eases to it (PICTURE_SETTLE_MS) while the picture develops.
 */
export const SITE_PICTURE = Object.freeze({ width: 1024, height: 1024 });

/** How long the box takes to ease from the waiting shape to the picture's own, in ms (styles.css `--picture-settle` says the same). */
export const PICTURE_SETTLE_MS = 320;

/**
 * The waiting box (whole px) in a window `viewportWidth` wide: the box of a picture of the site's size (`picture`; SITE_PICTURE when it is
 * not known) as it is drawn (ui/thumbSize.js).
 */
export const waitBoxSize = (viewportWidth, picture = null) => thumbSize(picture ?? SITE_PICTURE, { maxWidth: thumbMaxWidth(viewportWidth) });

/**
 * How long a reply's tool must have been drawing before the box shows, in ms. A drawing refused before any request leaves — not enough
 * points, the owner's vault, the breaker, a message already drawn for — ends well within a second; a request to the vendor takes the
 * measured 15–30 s. So a box that shows is almost always a picture actually being drawn, and a quick refusal never flashes one.
 */
export const PICTURE_BOX_AFTER_MS = 1000;

/** A picture whose box was shown at least this long before it landed develops in it; less, it is simply there (owner's rule). */
export const PICTURE_WATCHED_MS = 300;

/**
 * The usual longest time a picture takes, in ms: the measured upper end (a picture takes about 15–30 s; the service's `IMAGES.minTimeMs`
 * default is the same 30 s). The web is not sent the service's figure. Past it the line says the drawing is taking longer than usual.
 */
export const PICTURE_USUAL_MS = 30_000;

/** What a reply says while its tool draws a picture (pages/AgentChatBits.jsx). */
export const DRAWING_LINE = "正在画图…";
/** What is announced of a reply that carries a failed card (pages/ChatView.jsx). */
export const PICTURE_FAILED_LINE = "图片创作失败";

/** Which line the box says after `elapsedMs` of drawing: `usual` (正在画图… and how long it usually takes), then `long`. */
export const pictureStage = (elapsedMs) => (elapsedMs < PICTURE_USUAL_MS ? "usual" : "long");

/**
 * Whether the reply that takes the bubble's place takes over the box's loader: it is the reply of the run whose box was shown (its `seq`
 * after the run's `since`; `boxAt`: when the box was first shown, null: never), and it carries a picture (`picture`) — which develops in
 * the loader only when the box was shown at least PICTURE_WATCHED_MS by `now` — or the failed card of a picture that did not come
 * (`failed`), which the box already was. Anything else — a picture of history, one from another device, after a reload — is simply there.
 */
export function pictureArrives({ picture, failed = false, seq, since, boxAt, now }) {
  if ((!picture && !failed) || typeof boxAt !== "number" || typeof since !== "number" || typeof seq !== "number" || seq <= since) return false;
  return picture ? now - boxAt >= PICTURE_WATCHED_MS : true;
}
