import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { useApp } from "./helpers/harness.ts";

/**
 * A1 of the back office (docs/design/2026-12-07-admin-foundation.md §2a): with `ADMIN_ORIGIN` UNSET nothing of the admin surface exists and
 * the people's site answers byte for byte as before. The snapshot beside this file (`__snapshots__/admin-host-golden.test.ts.snap`) was
 * RECORDED ON THE CODE BEFORE THE BACK OFFICE (commit 7bf77dac's src/): every later run must give exactly those answers — status, the
 * headers that say what a response is, and the body — for a set that touches every kind of route: the API, the people's auth mount, the
 * web client's wildcard and files, the WebSocket path, unknown paths and hosts, and the admin paths (404 then as now).
 */
const outer = mkdtempSync(path.join(tmpdir(), "af-golden-"));
const dist = path.join(outer, "dist");
mkdirSync(path.join(dist, "assets"), { recursive: true });
writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>golden</title>");
writeFileSync(path.join(dist, "assets", "index-AbCdEfGh.js"), "console.log('golden')");
writeFileSync(path.join(dist, "robots.txt"), "User-agent: *");

const { app } = useApp({ agentWorker: false, env: { WEB_DIST: dist } });

/** The headers that say what a response is (never a date, an ETag or a file time, which change by themselves). */
const KEPT = ["content-type", "cache-control", "content-security-policy", "x-content-type-options", "x-frame-options", "referrer-policy", "permissions-policy", "strict-transport-security", "location", "allow", "content-length", "access-control-allow-origin"];

const GOLDEN_REQUESTS: Array<{ method: "GET" | "HEAD" | "POST" | "OPTIONS" | "PUT" | "DELETE"; url: string; headers?: Record<string, string>; payload?: unknown }> = [
  { method: "GET", url: "/api/health" },
  { method: "HEAD", url: "/api/health" },
  { method: "GET", url: "/api/health", headers: { host: "127.0.0.1:3000" } },
  { method: "GET", url: "/api/health", headers: { host: "something.up.railway.app" } },
  { method: "OPTIONS", url: "/api/health" },
  { method: "GET", url: "/api/site" },
  { method: "GET", url: "/api/me" },
  { method: "GET", url: "/api/me", headers: { host: "admin.localhost:5174" } },
  { method: "POST", url: "/api/auth/sign-in/email", payload: { email: "nobody@example.test", password: "wrong-password-0" } },
  { method: "POST", url: "/api/auth/sign-in/email", headers: { origin: "http://localhost:5173" }, payload: { email: "nobody@example.test", password: "wrong-password-0" } },
  { method: "POST", url: "/api/auth/sign-in/email", headers: { origin: "http://evil.example" }, payload: { email: "nobody@example.test", password: "wrong-password-0" } },
  { method: "POST", url: "/api/auth/sign-up/email", payload: {} },
  { method: "POST", url: "/api/register", payload: {} },
  { method: "GET", url: "/api/ws?ticket=abc" },
  { method: "GET", url: "/api/nothing-here" },
  { method: "PUT", url: "/api/nothing-here", payload: {} },
  { method: "DELETE", url: "/api/me" },
  { method: "GET", url: "/api/admin/me" },
  { method: "GET", url: "/api/admin/session" },
  { method: "POST", url: "/api/admin/auth/sign-in/email", payload: { email: "nobody@example.test", password: "wrong-password-0" } },
  { method: "POST", url: "/api/admin/auth/sign-in/email", headers: { host: "admin.localhost:5174", origin: "http://admin.localhost:5174" }, payload: {} },
  { method: "GET", url: "/" },
  { method: "HEAD", url: "/" },
  { method: "GET", url: "/chats/some-thing" },
  { method: "GET", url: "/robots.txt" },
  { method: "GET", url: "/assets/index-AbCdEfGh.js" },
  { method: "GET", url: "/assets/missing-XyZaBcDe.js" },
  { method: "GET", url: "/", headers: { host: "admin.localhost:5174" } },
  { method: "GET", url: "/setup-password?token=x", headers: { host: "admin.localhost:5174" } },
  { method: "GET", url: "/", headers: { host: "unknown.example" } },
  { method: "GET", url: "/.well-known/apple-app-site-association" },
];

describe("ADMIN_ORIGIN unset: the people's site answers exactly as before the back office", () => {
  it("every answer of the set equals the one recorded on the code before it", async () => {
    const answers = [];
    for (const r of GOLDEN_REQUESTS) {
      const res = await app.inject({ method: r.method, url: r.url, headers: { host: "localhost:5173", ...r.headers }, ...(r.payload === undefined ? {} : { payload: r.payload as object }) });
      const headers = Object.fromEntries(KEPT.filter((h) => res.headers[h] !== undefined).map((h) => [h, String(res.headers[h])]));
      answers.push({ request: `${r.method} ${r.url}${r.headers?.host ? ` @${r.headers.host}` : ""}${r.headers?.origin ? ` origin=${r.headers.origin}` : ""}`, status: res.statusCode, setCookie: res.headers["set-cookie"] !== undefined, headers, body: res.body });
    }
    expect(answers).toMatchSnapshot();
  });
});
