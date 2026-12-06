// When the waiting box of a picture being drawn shows, what its line says when, and whether the picture that lands in its place shows
// through its dots (pictures in chat; ui/PictureWait.jsx, pages/AgentChatBits.jsx). Pure.
import { thumbMaxWidth, thumbSize } from "./thumbSize.js";

/**
 * The picture's size as the service asks for it by default (service config.ts `IMAGES.model.size`, 1024x1024). The web is told neither
 * the size the site set nor the shape the vendor sends (its probe asked 1024x1024 and was sent 1536x1024), so the waiting box takes this
 * shape and the picture's own shape replaces it once it is decoded — no change at all when the two agree.
 */
export const SITE_PICTURE = Object.freeze({ width: 1024, height: 1024 });

/** The waiting box (whole px) in a window `viewportWidth` wide: the site picture's box as a picture of that size is drawn (ui/thumbSize.js). */
export const waitBoxSize = (viewportWidth) => thumbSize(SITE_PICTURE, { maxWidth: thumbMaxWidth(viewportWidth) });

/**
 * How long a reply's tool must have been drawing before the box shows, in ms. A drawing refused before any request leaves — not enough
 * points, the owner's vault, the breaker, a message already drawn for — ends well within a second; a request to the vendor takes the
 * measured 15–30 s. So a box that shows is almost always a picture actually being drawn, and a quick refusal never flashes one.
 */
export const PICTURE_BOX_AFTER_MS = 1000;

/** A picture whose box was shown at least this long before it landed shows through the dots; less, it is simply there (owner's rule). */
export const PICTURE_WATCHED_MS = 300;

/**
 * The box's fade when the drawing ends (the run's push says no tool runs any more), in ms: the reduced-motion arrival's length — long
 * enough not to read as a flash, short enough not to linger over the Agent's words. Until the service says whether a picture was made,
 * the box leaves either way; a picture that then lands takes its place again (`usePictureArrival`).
 */
export const PICTURE_BOX_LEAVE_MS = 200;

/**
 * The usual longest time a picture takes, in ms: the measured upper end (a picture takes about 15–30 s; the service's `IMAGES.minTimeMs`
 * default is the same 30 s). The web is not sent the service's figure. Past it the line says the drawing is taking longer than usual.
 */
export const PICTURE_USUAL_MS = 30_000;

/** The reduced-motion arrival: a plain fade this long (owner's rule; styles.css `picture-fade` lasts as long). */
export const ARRIVE_FADE_MS = 200;

/** Which line the box says after `elapsedMs` of drawing: `usual` (正在画图… and how long it usually takes), then `long`. */
export const pictureStage = (elapsedMs) => (elapsedMs < PICTURE_USUAL_MS ? "usual" : "long");

/**
 * Whether the reply that takes the bubble's place shows its picture through the dots: it carries a picture (`picture`), it is the reply
 * of the run whose box was shown (its `seq` after the run's `since`), and that box was shown at least PICTURE_WATCHED_MS by `now`
 * (`boxAt`: when it was first shown; null: never). Anything else — a picture of history, one from another device, after a reload — is
 * simply there.
 */
export function pictureArrives({ picture, seq, since, boxAt, now }) {
  if (!picture || typeof boxAt !== "number" || typeof since !== "number" || typeof seq !== "number") return false;
  return seq > since && now - boxAt >= PICTURE_WATCHED_MS;
}
