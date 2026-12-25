/**
 * Calls `draw` once the page's styles are here. The build puts them in the body, after what the page shows while it opens (vite.config.mjs
 * `stylesAfterOpening`), and Safari runs the app's script without waiting for those: drawn then, the app would stand there without them.
 * Where one did not come the app is not drawn: /theme.js has seen it (`data-opening`), says so and loads the page again. A style that something
 * else put into the page (an extension, a translator) is not waited for.
 */
export function whenStyled(draw) {
  const links = [...document.querySelectorAll('link[rel="stylesheet"][href^="/assets/"]')];
  // (A style that failed has a sheet too, in Chrome.)
  const styled = () => !document.documentElement.dataset.opening && (document.readyState === "complete" || links.every((link) => link.sheet));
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
