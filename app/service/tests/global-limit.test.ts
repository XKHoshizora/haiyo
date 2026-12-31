import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { GLOBAL_PER_ADDRESS_PER_MINUTE } from "../src/app.ts";
import { SMALL_PER_ADDRESS_PER_MINUTE, SMALL_PER_PERSON_PER_MINUTE } from "../src/attachments/small.ts";
import { signUp } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Security review S1-3 (2026-12-08): many routes had no budget at all, and `GET /api/health` (anonymous) runs a statement: a client
 * looping on them over many connections could hold every pool connection. Now every route but the sockets and the uploads counts
 * toward one generous budget per client address (`GLOBAL_PER_ADDRESS_PER_MINUTE`, times `RATE_LIMIT_SCALE`); a route with a limit of
 * its own per address (registration, the push avatar link …) counts toward that one instead.
 */

// The web client's files (WEB_DIST), as the image serves them.
const dist = mkdtempSync(path.join(tmpdir(), "af-ceiling-"));
mkdirSync(path.join(dist, "assets"), { recursive: true });
writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>Haiyo</title>");
writeFileSync(path.join(dist, "assets", "index-AbCdEfGh.js"), "console.log(1)");
afterAll(() => rmSync(dist, { recursive: true, force: true }));

// Scale 0.01: the ceiling is 12 a minute here (1 200 × 0.01).
const { app } = useApp({ env: { RATE_LIMIT_SCALE: "0.01", WEB_DIST: dist } });
const CEILING = Math.round(GLOBAL_PER_ADDRESS_PER_MINUTE * 0.01);
const get = (url: string, remoteAddress: string) => app.inject({ method: "GET", url, remoteAddress });

describe("one ceiling per client address over every route", () => {
  it("is 1 200 a minute at scale 1", () => {
    expect(GLOBAL_PER_ADDRESS_PER_MINUTE).toBe(1200);
    expect(CEILING).toBe(12);
  });

  it("GET /api/health: the ceiling, then 429 rate_limited without touching the database; another address is unaffected", async () => {
    for (let i = 0; i < CEILING; i++) expect((await get("/api/health", "10.9.0.1")).statusCode).toBe(200);
    const over = await get("/api/health", "10.9.0.1");
    expect([over.statusCode, over.json()]).toEqual([429, { error: "rate_limited" }]);
    expect((await get("/api/health", "10.9.0.2")).statusCode).toBe(200);
  });

  it("is one budget for all the routes it covers, an IPv6 client's /64 included", async () => {
    const urls = ["/api/site", "/api/me", "/api/health", "/api/social"];
    for (let i = 0; i < CEILING; i++) expect((await get(urls[i % urls.length]!, `2001:db8:9:1::${i + 1}`)).statusCode).not.toBe(429);
    expect((await get("/api/me", "2001:db8:9:1::ffff")).json()).toEqual({ error: "rate_limited" });
    expect((await get("/api/me", "2001:db8:9:2::1")).statusCode).toBe(401);
  });

  it("does not count the sync socket nor the uploads (each has budgets of its own)", async () => {
    for (let i = 0; i < CEILING * 2; i++) {
      expect((await get("/api/ws", "10.9.0.3")).statusCode).not.toBe(429);
      const upload = await app.inject({ method: "POST", url: "/api/conversations/00000000-0000-4000-8000-000000000001/attachments", remoteAddress: "10.9.0.3" });
      expect(upload.statusCode).not.toBe(429);
    }
    expect((await get("/api/health", "10.9.0.3")).statusCode).toBe(200);
  });

  it("does not count a grid's small pictures: a person's have a limit of their own, wherever they ask from, and so have an address's", async () => {
    expect(SMALL_PER_PERSON_PER_MINUTE).toBeGreaterThan(1000);
    const [mine, everybodys] = [SMALL_PER_PERSON_PER_MINUTE, SMALL_PER_ADDRESS_PER_MINUTE].map((n) => Math.round(n * 0.01)) as [number, number];
    const { cookie } = await signUp(app, "scroller");
    const url = "/api/pictures/00000000-0000-4000-8000-000000000001/small";
    const tile = async (remoteAddress: string, headers = {}) => (await app.inject({ method: "GET", url, remoteAddress, headers })).statusCode;
    const seen: number[] = [];
    for (let i = 0; i < mine; i++) seen.push(await tile("10.9.0.7", { cookie }));
    expect(new Set(seen)).toEqual(new Set([404]));
    expect([await tile("10.9.0.7", { cookie }), await tile("10.9.0.8", { cookie })]).toEqual([429, 429]);
    expect((await get("/api/health", "10.9.0.7")).statusCode).toBe(200);
    // Whoever else is behind that address has theirs; a machine there comes to an end too.
    for (let i = seen.length + 1; i < everybodys; i++) expect(await tile("10.9.0.7")).toBe(401);
    expect(await tile("10.9.0.7")).toBe(429);
    expect((await get("/api/health", "10.9.0.7")).statusCode).toBe(200);
  });

  it("review H2: does not count the web client's files (no database behind them), so the app always loads and can say its own line", async () => {
    for (let i = 0; i < CEILING * 2; i++) {
      for (const url of ["/", "/chats/a", "/assets/index-AbCdEfGh.js"]) expect((await get(url, "10.9.0.5")).statusCode).toBe(200);
    }
    expect((await get("/api/health", "10.9.0.5")).statusCode).toBe(200);
  });

  it("review H2: a page navigation over the ceiling gets a plain line in a page, never raw JSON; a script's request still gets JSON", async () => {
    for (let i = 0; i < CEILING; i++) await get("/api/health", "10.9.0.6");
    const nav = await app.inject({ method: "GET", url: "/api/site", remoteAddress: "10.9.0.6", headers: { "sec-fetch-mode": "navigate", accept: "text/html,application/xhtml+xml" } });
    expect(nav.statusCode).toBe(429);
    expect(nav.headers["content-type"]).toMatch(/^text\/html; charset=utf-8/);
    expect(nav.body).toContain("访问太频繁了，请等一分钟再刷新。");
    expect(nav.body).not.toContain("rate_limited");
    // An older browser without Sec-Fetch headers: a GET that asks for a page.
    const old = await app.inject({ method: "GET", url: "/api/site", remoteAddress: "10.9.0.6", headers: { accept: "text/html,*/*;q=0.8" } });
    expect([old.statusCode, old.headers["content-type"]]).toEqual([429, expect.stringMatching(/^text\/html/)]);
    const script = await app.inject({ method: "GET", url: "/api/site", remoteAddress: "10.9.0.6", headers: { accept: "application/json" } });
    expect([script.statusCode, script.json()]).toEqual([429, { error: "rate_limited" }]);
  });

  it("sends no x-ratelimit headers; registration keeps its own budget and its headers", async () => {
    const health = await get("/api/health", "10.9.0.4");
    expect(Object.keys(health.headers).filter((h) => h.startsWith("x-ratelimit") || h === "retry-after")).toEqual([]);
    const register = await app.inject({ method: "POST", url: "/api/register", remoteAddress: "10.9.0.4", payload: {} });
    expect(register.statusCode).toBe(400);
    expect(register.headers["x-ratelimit-limit"]).toBe("1");
    expect((await app.inject({ method: "POST", url: "/api/register", remoteAddress: "10.9.0.4", payload: {} })).headers["retry-after"]).toBeDefined();
  });
});
