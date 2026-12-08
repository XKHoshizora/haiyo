import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const root = path.dirname(fileURLToPath(import.meta.url));

// The back office's own build (docs/design/2026-12-07-admin-foundation.md §2a): served on the admin host only, by the same service,
// beside `/api/admin/*`. In development the browser talks to Vite and `/api/admin` is forwarded unchanged to the service with the
// browser's own Host and Origin (`changeOrigin: false`), so the service's ADMIN_ORIGIN must be this origin (http://127.0.0.1:5274).
export default defineConfig({
  root,
  build: {
    // The same browsers as app/web (its README "Browsers").
    target: ["chrome111", "edge111", "firefox114", "safari16.4", "ios16.4"],
    outDir: "dist",
    emptyOutDir: true,
  },
  server: {
    host: "127.0.0.1",
    port: 5274,
    strictPort: true,
    proxy: { "/api/admin": { target: "http://127.0.0.1:8787", changeOrigin: false } },
  },
  test: {
    environment: "jsdom",
    include: ["tests/**/*.test.{js,jsx}"],
    setupFiles: ["tests/setup.js"],
    testTimeout: 20000,
  },
  plugins: [react()],
});
