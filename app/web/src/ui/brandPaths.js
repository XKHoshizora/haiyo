// A brand's mark as the owner's model selector draws one (vendor/hoshizora-design/ai-model-selector.mjs: a provider's or a model's
// `mark`, ONE path on a 24 × 24 canvas, filled in the text's colour): read from the app's one set of marks (src/assets/model-brands,
// lobe-icons, MIT; the same files src/ui/ModelBrand.jsx shows), never drawn by hand. A file is used when everything it draws is
// <path> elements on a 24 × 24 viewBox with no transform: their path data joined is its silhouette (its colours are not kept). Checked
// in Chromium on 2026-12-12: each such silhouette, filled nonzero as the component fills it, covers the file's own drawing to within
// 0.4 % of its pixels (openai, moonshot and grok declare evenodd and draw the same). A file with any other element (hunyuan's circle)
// has none: the component then shows the provider's first character. Only path data is taken (letters of the path grammar and
// numbers), never markup.

import { messageCircleData } from "../icons.js";

const FILES = import.meta.glob("../assets/model-brands/*.svg", { query: "?raw", import: "default", eager: true });

/** Only the path grammar: commands, numbers, separators. */
const PATH_DATA = /^[MmZzLlHhVvCcSsQqTtAa0-9eE.,\s+-]+$/;
/** Elements that draw something other than a path, or move what is drawn. */
const OTHER = /<(?:circle|rect|ellipse|line|polyline|polygon|use|image|text|mask|clipPath|pattern|g)\b|transform=/i;

/** The silhouette of one file, or null when it cannot be one path (see the top). */
export function silhouetteOf(svg) {
  if (typeof svg !== "string" || !/<svg\b[^>]*\sviewBox="0 0 24 24"/.test(svg) || OTHER.test(svg)) return null;
  const parts = [...svg.matchAll(/<path\b[^>]*?\sd="([^"]+)"/g)].map((m) => m[1].trim());
  if (parts.length === 0 || parts.length !== (svg.match(/<path\b/g) ?? []).length || parts.some((d) => !PATH_DATA.test(d))) return null;
  return parts.join(" ");
}

/** brand → its silhouette, for the brands whose file can be one (the brand is the file's name, without `-color`). */
export const BRAND_PATHS = Object.freeze(
  Object.fromEntries(
    Object.entries(FILES).flatMap(([file, svg]) => {
      const brand = /\/([a-z]+)(?:-color)?\.svg$/.exec(file)?.[1];
      const d = brand ? silhouetteOf(svg) : null;
      return d ? [[brand, d]] : [];
    }),
  ),
);

/** The mark of `brand` for the model selector, or null (none of its own). */
export const brandPath = (brand) => (typeof brand === "string" && Object.hasOwn(BRAND_PATHS, brand) ? BRAND_PATHS[brand] : null);

/** A shipped icon's drawing data (lucide's: {size, node: [[tag, attrs], …]}) as one path, or null when it draws anything but paths on a 24 × 24 canvas. */
export function pathOfIcon(data) {
  const node = data?.size === 24 && Array.isArray(data.node) ? data.node : null;
  if (!node?.length || node.some(([tag, attrs]) => tag !== "path" || typeof attrs?.d !== "string" || !PATH_DATA.test(attrs.d))) return null;
  return node.map(([, attrs]) => attrs.d.trim()).join(" ");
}

/** The site's own models' mark in the picker: MessageCircle's drawing (src/icons.js), the selector filling it — a speech bubble. */
export const SITE_MARK = pathOfIcon(messageCircleData);

/**
 * A model without a brand of its own, in the picker: a chip (the generic mark of src/ui/ModelBrand.jsx) as one filled path — its body
 * a ring (an outer square drawn clockwise, an inner one counter-clockwise: a hole under the nonzero fill), two pins on each side.
 */
export const GENERIC_MARK =
  "M6 6h12v12H6z M8 8v8h8V8z M9 2h2v4H9z M13 2h2v4h-2z M9 18h2v4H9z M13 18h2v4h-2z M2 9h4v2H2z M2 13h4v2H2z M18 9h4v2h-4z M18 13h4v2h-4z";
