// Haiyo's appearance before the first paint: the choice kept by this browser (外观, src/ui/theme.js; the key haiyo.theme), else the
// system's. A classic script of its own (index.html loads it before the styles; the page allows no inline script). It does what
// src/ui/theme.js `applyTheme` does, and tests/theme.test.jsx runs both and holds them equal.
(function () {
  var choice = "system";
  try {
    var saved = window.localStorage.getItem("haiyo.theme");
    if (saved === "light" || saved === "dark") choice = saved;
  } catch (e) {
    // (A blocked storage: the system's.)
  }
  var systemDark = false;
  try {
    systemDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch (e) {
    // (No media queries: light.)
  }
  var resolved = choice === "system" ? (systemDark ? "dark" : "light") : choice;
  var root = document.documentElement;
  if (choice === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", choice);
  root.classList.remove(resolved === "dark" ? "light" : "dark");
  root.classList.add(resolved);
  var color = document.querySelector('meta[name="theme-color"]');
  if (color) color.setAttribute("content", resolved === "dark" ? "#121020" : "#f1effd");
  var scheme = document.querySelector('meta[name="color-scheme"]');
  if (scheme) scheme.setAttribute("content", resolved);
})();
