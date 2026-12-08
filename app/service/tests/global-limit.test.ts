import { describe, expect, it } from "vitest";
import { GLOBAL_PER_ADDRESS_PER_MINUTE } from "../src/app.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Security review S1-3 (2026-12-08): many routes had no budget at all, and `GET /api/health` (anonymous) runs a statement: a client
 * looping on them over many connections could hold every pool connection. Now every route but the sockets and the uploads counts
 * toward one generous budget per client address (`GLOBAL_PER_ADDRESS_PER_MINUTE`, times `RATE_LIMIT_SCALE`); a route with a limit of
 * its own per address (registration, the push avatar link …) counts toward that one instead.
 */

// Scale 0.01: the ceiling is 12 a minute here (1 200 × 0.01).
const { app } = useApp({ env: { RATE_LIMIT_SCALE: "0.01" } });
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

  it("sends no x-ratelimit headers; registration keeps its own budget and its headers", async () => {
    const health = await get("/api/health", "10.9.0.4");
    expect(Object.keys(health.headers).filter((h) => h.startsWith("x-ratelimit") || h === "retry-after")).toEqual([]);
    const register = await app.inject({ method: "POST", url: "/api/register", remoteAddress: "10.9.0.4", payload: {} });
    expect(register.statusCode).toBe(400);
    expect(register.headers["x-ratelimit-limit"]).toBe("1");
    expect((await app.inject({ method: "POST", url: "/api/register", remoteAddress: "10.9.0.4", payload: {} })).headers["retry-after"]).toBeDefined();
  });
});
