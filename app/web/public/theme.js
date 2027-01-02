// Three things that must be there before the app is: its appearance, the size of its words, and, below them, what happens when the app's own
// files do not come.
//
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

// The size of its words: the step kept by this browser (字号, src/ui/textSize.js; the key haiyo.text-size), 标准 when there is none. Here as
// well, so that the page never opens in one size and jumps to another; tests/text-size.test.jsx holds the two equal.
(function () {
  try {
    var size = { small: "90%", large: "115%", larger: "130%", largest: "150%" }[window.localStorage.getItem("haiyo.text-size")];
    if (size) document.documentElement.style.fontSize = size;
  } catch (e) {
    // (A blocked storage: 标准.)
  }
})();

// The app's script or styles did not come: a line that dropped, or a page kept from before a deployment, which asks for files that are gone.
// Only a file's own failure counts; one that is slow says nothing, and nothing is said about it. The server is asked whether it is there:
//   - it is: the page loads itself again, which brings the newest files. The first time after two seconds (Safari drops what a page still loads
//     the moment the person goes elsewhere, and a reload would take the place of that) and without a word, then after longer and with the line in
//     index.html, which has a button; three times in a row, no more.
//   - it is not: the line says so, and the server is asked again, less and less often, and at once when the browser says it is online or the page
//     is looked at again. Once it answers the page loads itself again, at once; that is one of the three as well (a file that is missing for good,
//     on a line that comes and goes, would have no end). A row is over when the page has opened, or the person has pressed the button.
// `data-opening` on <html>: "" from here on, "failed" when a file did not come (the app is then not drawn without its styles: src/ui/whenStyled.js),
// "said" when the person is told. Written for browsers too old for the app as well: those are told what to do (their script stops as it is read).
(function () {
  var root = document.documentElement;
  root.setAttribute("data-opening", "");
  var KEY = "haiyo.opened-again";
  /** How long before the page loads itself again, by how often it has in this row. */
  var WAITS = [2000, 10000, 30000];
  /** How long an answer is waited for. */
  var ANSWER_MS = 10000;
  var ask = 5000;
  var asking = false;
  var away = false;
  var timer = null;

  function opening() {
    return document.querySelector(".opening");
  }
  function again() {
    window.location.reload();
  }
  function say(words) {
    var line = opening() && document.querySelector('.opening [role="alert"]');
    if (!line) return;
    if (words) line.querySelector("span").textContent = words;
    line.querySelector("a").onclick = function (e) {
      // (The link alone would lose what follows a # in the address. A person's own try begins a new row.)
      e.preventDefault();
      rowOver();
      again();
    };
    root.setAttribute("data-opening", "said");
  }

  /** How often the page has loaded itself again in this row; as many times as it may where that cannot be kept. */
  function count(add) {
    try {
      var n = Number(window.sessionStorage.getItem(KEY)) || 0;
      if (add) window.sessionStorage.setItem(KEY, String(n + 1));
      return n;
    } catch (err) {
      return WAITS.length;
    }
  }
  function rowOver() {
    try {
      window.sessionStorage.removeItem(KEY);
    } catch (err) {
      // (Nothing is kept, then.)
    }
  }
  function onceMore() {
    if (count(true) < WAITS.length) again();
    else say(); // (The tab's storage can be read and takes nothing more: it cannot count, and a row could have no end.)
  }

  function answered(there) {
    if (!asking) return;
    asking = false;
    clearTimeout(timer);
    if (there) {
      var n = count(false);
      if (n > 0) say();
      if (n >= WAITS.length) return;
      // (Back after it was away: that is news, and nothing to wait for.)
      if (away) onceMore();
      else timer = setTimeout(onceMore, WAITS[n]);
      return;
    }
    if (there === false) away = true;
    say();
    timer = setTimeout(look, ask);
    ask = Math.min(2 * ask, 60000);
  }

  function look() {
    if (asking || !opening()) return;
    asking = true;
    clearTimeout(timer);
    timer = setTimeout(answered, ANSWER_MS);
    window
      .fetch("/", { cache: "no-store" })
      .then(function (res) {
        return res.ok ? res.text() : "";
      })
      .then(function (page) {
        // (A hotel's sign-in answers too.)
        return page.indexOf("/theme.js") >= 0;
      })
      .catch(function () {
        return false;
      })
      .then(answered);
  }

  /** Whether `address` is one of the app's own files, the build's or (in development) Vite's: not what an extension or a translator put into the page. */
  function ours(address) {
    var home = window.location.origin;
    return String(address).indexOf(home + "/") === 0 && /^\/(assets|src|node_modules|@\w+)\//.test(String(address).slice(home.length));
  }

  window.addEventListener(
    "error",
    function (e) {
      if (!opening() || root.getAttribute("data-opening") !== "") return;
      var file = e.target;
      if (file === window || !file) {
        // The script came and stopped: nothing will be drawn.
        if (!ours(e.filename)) return;
        root.setAttribute("data-opening", "failed");
        say(String(e.message).indexOf("SyntaxError") >= 0 ? "浏览器版本太旧，请更新浏览器或系统后再打开" : "出了点问题，请重新加载");
      } else if ((file.tagName === "SCRIPT" && ours(file.src)) || (file.tagName === "LINK" && file.rel === "stylesheet" && ours(file.href))) {
        root.setAttribute("data-opening", "failed");
        look();
      }
    },
    true,
  );
  // (Loaded with all its files: it has opened.)
  window.addEventListener("load", function () {
    if (root.getAttribute("data-opening") === "") rowOver();
  });
  window.addEventListener("online", function () {
    if (root.getAttribute("data-opening") === "" || !opening()) return;
    away = true;
    look();
  });
  document.addEventListener("visibilitychange", function () {
    if (away && document.visibilityState === "visible") look();
  });
})();
