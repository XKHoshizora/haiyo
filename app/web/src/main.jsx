import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.jsx";
import "./styles.css";
import "./styles/social.css";
import "./styles/others.css";
import "./styles/look.css";
// (The chips staged for a message and an album's grid: last, as they came when their pages' chunk loaded them — T8.)
import "./styles/staging.css";
import "./styles/album.css";
import "./styles/timers.css";
import "./styles/display-cards.css";
import "./styles/chart.css";
import "./styles/file-viewer.css";
import "./styles/forward.css";
import "./styles/find.css";
import { installStaleChunkReload } from "./staleChunk.js";
import { startShell } from "./shell/bridge.js";
import { startWebPush } from "./shell/webPush.js";
import { startKbdFlags } from "./ui/kbdFlags.js";
import { startKbdDebug } from "./ui/kbdDebug.js";
import { startTextSize } from "./ui/textSize.js";
import { startTheme } from "./ui/theme.js";
import { whenStyled } from "./ui/whenStyled.js";

installStaleChunkReload();
startTheme(); // (外观: what public/theme.js applied before the first paint, kept and followed from here on.)
startTextSize(); // (字号: the same.)
startShell(); // (The iOS app's shell, when this page is in it: `hello` and its events.)
startWebPush(); // (A browser's own notifications: what their worker says. Nothing in the iOS app.)
// The composer's keyboard mode (from what the page runs in; inside the shell set again when its `hello` says the build) and the developer flags
// (`?kbd=3|0|plain|auto`, `?kbdebug=1`; stored per device), before the first render.
const kbd = startKbdFlags();
if (kbd.debug) startKbdDebug();

whenStyled(() =>
  createRoot(document.getElementById("root")).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  ),
);
