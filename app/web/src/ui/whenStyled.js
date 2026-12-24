/**
 * Calls `draw` once the page's styles are here. The build puts them in the body, after what the page shows while it opens (vite.config.mjs
 * `stylesAfterOpening`), and Safari runs the app's script without waiting for those: drawn then, the app would stand there without them.
 * One that cannot be had holds nothing up: with everything the page asked for come or failed, it is drawn as it is.
 */
export function whenStyled(draw) {
  const links = [...document.querySelectorAll('link[rel="stylesheet"]')];
  const styled = () => document.readyState === "complete" || links.every((link) => link.sheet);
  if (styled()) return draw();
  const look = () => {
    if (!styled()) return;
    document.removeEventListener("load", look, true);
    window.removeEventListener("load", look);
    draw();
  };
  document.addEventListener("load", look, true); // (each style's own, which does not bubble; the page's goes to the window alone)
  window.addEventListener("load", look);
  return undefined;
}
