import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const root = path.dirname(fileURLToPath(import.meta.url));

/**
 * The files pdf.js asks for by address when a PDF needs them (src/ui/pdfDocument.js): the character maps, the standard fonts, and the
 * JavaScript decoders it runs where WebAssembly is not allowed (the page's Content-Security-Policy), with their licences. Never part of a
 * bundle: beside the page, in a folder named by the version so that a new one is another address, and served in development the same way.
 */
function pdfFiles() {
  const from = path.join(root, "node_modules/pdfjs-dist");
  const { version } = JSON.parse(readFileSync(path.join(from, "package.json"), "utf8"));
  const wanted = { cmaps: /./, standard_fonts: /./, wasm: /_nowasm_fallback\.js$|^LICENSE_(PDFJS_)?(JBIG2|OPENJPEG)$/ };
  const files = new Map(
    Object.entries(wanted).flatMap(([dir, names]) =>
      readdirSync(path.join(from, dir)).filter((name) => names.test(name)).map((name) => [`assets/pdfjs-${version}/${dir}/${name}`, path.join(from, dir, name)]),
    ),
  );
  return {
    name: "pdf-files",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const file = files.get((req.url ?? "").split("?")[0].slice(1));
        if (!file) return next();
        // (A module must come as JavaScript; the others are read as bytes.)
        res.setHeader("Content-Type", file.endsWith(".js") ? "text/javascript" : "application/octet-stream");
        res.end(readFileSync(file));
      });
    },
    generateBundle() {
      for (const [fileName, file] of files) this.emitFile({ type: "asset", fileName, source: readFileSync(file) });
    },
  };
}

/**
 * The built page's styles, moved from its head to right after what it shows while it opens (index.html `.opening`): a browser draws nothing
 * until the styles of the head have come, and draws what stands before those of the body. The app is drawn once they are here
 * (src/ui/whenStyled.js).
 */
function stylesAfterOpening() {
  return {
    name: "styles-after-opening",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html) {
        const styles = [];
        const rest = html.replace(/\s*<link rel="stylesheet"[^>]*>/g, (link) => (styles.push(link), ""));
        return rest.replace(/\s*<\/body>/, (end) => styles.join("") + end);
      },
    },
  };
}

// In development the browser talks to Vite (same origin as APP_ORIGIN); `/api`, including
// the WebSocket, is forwarded unchanged to the service. `changeOrigin: false` keeps the
// Host and Origin headers as the browser sent them (http://127.0.0.1:5273).
export default defineConfig({
  root,
  build: {
    // The browsers the bundle needs, stated rather than left to Vite's default (which it is today: "baseline widely
    // available" in Vite 8): Chrome and Edge 111, Firefox 114, Safari and iOS 16.4. The floor is set by what the code
    // itself uses — the RegExp lookbehind of the mention address pattern (data/mentions.js; Safari 16.4) and of the
    // Markdown worker's GFM autolinks — and older browsers fail to parse the bundle at all (README "Browsers").
    target: ["chrome111", "edge111", "firefox114", "safari16.4", "ios16.4"],
    outDir: "dist",
    emptyOutDir: true,
    // The maths fonts (KaTeX's, in the Markdown chunk) are files served from the same origin, never inlined as data:
    // URLs: the page's Content-Security-Policy allows fonts from 'self' only.
    assetsInlineLimit: (file) => (/\.(woff2?|ttf|otf|eot)$/i.test(file) ? false : undefined),
  },
  // The Markdown worker (src/ui/markdownWorker.js) is a module worker in a same-origin file of its own: the page's
  // Content-Security-Policy (script-src 'self') allows it as it stands. Never a blob: or data: worker.
  worker: { format: "es" },
  resolve: {
    alias: [
      // The parser's entity decoder has a "browser" build that decodes through the DOM; the worker has no DOM, so
      // the plain one (its "worker" build) is used. Only the worker bundles the parser.
      { find: /^decode-named-character-reference$/, replacement: path.join(root, "node_modules/decode-named-character-reference/index.js") },
    ],
  },
  optimizeDeps: {
    include: ["react", "react-dom/client", "lucide-react"],
  },
  server: {
    host: "127.0.0.1",
    port: 5273,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8787",
        ws: true,
        changeOrigin: false,
      },
      // An assistant connected by URL finds its way and signs in outside /api (the service's agents/external/cloud/).
      "/oauth/": { target: "http://127.0.0.1:8787", changeOrigin: false },
      "/.well-known/oauth-": { target: "http://127.0.0.1:8787", changeOrigin: false },
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.{js,jsx}"],
    setupFiles: ["tests/setup.js"],
  },
  plugins: [react(), pdfFiles(), stylesAfterOpening()],
});
