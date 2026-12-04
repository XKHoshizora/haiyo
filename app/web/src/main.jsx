import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.jsx";
import "./styles.css";
import "./styles/social.css";
import "./styles/others.css";
import { installStaleChunkReload } from "./staleChunk.js";
import { startShell } from "./shell/bridge.js";
import { startKbdFlags } from "./ui/kbdFlags.js";
import { startKbdDebug } from "./ui/kbdDebug.js";

installStaleChunkReload();
startShell(); // (The iOS app's shell, when this page is in it: `hello` and its events. Nothing in a browser.)
// The keyboard's developer flags (`?kbd=3`, `?kbdebug=1`; stored per device), read once, before the first render.
const kbd = startKbdFlags();
if (kbd.debug) startKbdDebug(kbd.mode);

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
