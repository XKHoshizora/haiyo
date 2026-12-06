import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { ADMIN_AUTH_BASE_PATH } from "../src/admin/auth.ts";
import { ADMIN_AUTH_ENDPOINTS } from "../src/admin/routes.ts";
import { SERVICE_SECRET_VARIABLES, loadConfig } from "../src/config.ts";
import { signUp } from "./helpers/actors.ts";
import { NO_ANSWER_FLOOR, useApp } from "./helpers/harness.ts";
import { closeAllSockets, issueTicket, tryConnect } from "./helpers/ws.ts";

/**
 * A1 of the back office (docs/design/2026-12-07-admin-foundation.md §2a): two front doors, one process. With `ADMIN_ORIGIN` set, a hook
 * decides by the validated `Host` before any route runs: the people's routes, files, the web client's wildcard, the people's auth mount and
 * the WebSocket answer on the user host only; `/api/admin/*` and the operators' auth mount on the admin host only; `/api/health` on any;
 * every other host is a 404. A write on the admin host without `Origin` is refused. (With it unset: tests/admin-host-golden.test.ts.)
 */
const USER = "http://localhost:5173";
const USER_HOST = "localhost:5173";
const ADMIN = "http://admin.localhost:5174";
const ADMIN_HOST = "admin.localhost:5174";
const ADMIN_ENV = { ADMIN_ORIGIN: ADMIN, ADMIN_AUTH_SECRET: "operator-secret-operator-secret-0000000" };

const outer = mkdtempSync(path.join(tmpdir(), "af-hosts-"));
const dist = path.join(outer, "dist");
mkdirSync(path.join(dist, "assets"), { recursive: true });
writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>people</title>");
writeFileSync(path.join(dist, "assets", "index-AbCdEfGh.js"), "console.log(1)");

const { app } = useApp({ agentWorker: false, env: { ...ADMIN_ENV, WEB_DIST: dist } });

const at = (host: string, method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS", url: string, extra: { origin?: string; payload?: unknown; cookie?: string } = {}) =>
  app.inject({
    method,
    url,
    headers: { host, ...(extra.origin ? { origin: extra.origin } : {}), ...(extra.cookie ? { cookie: extra.cookie } : {}) },
    ...(extra.payload === undefined ? {} : { payload: extra.payload as object }),
  });

const NOT_FOUND = { error: "not_found" };

/**
 * The app as the people's helpers (signUp, issueTicket) reach it: on the user host. (Their `inject` names no host — light-my-request's
 * default `localhost:80` — which, with the host split on, is a host the site does not have.)
 */
const onUserHost = (): FastifyInstance =>
  new Proxy(app, {
    get(target, prop) {
      if (prop !== "inject") return Reflect.get(target, prop);
      return (opts: { headers?: Record<string, string> }) => target.inject({ ...opts, headers: { host: USER_HOST, ...opts.headers } } as never);
    },
  });

describe("configuration: ADMIN_ORIGIN and ADMIN_AUTH_SECRET", () => {
  const base = { DATABASE_URL: "postgres://x", APP_ORIGIN: USER, AUTH_SECRET: "test-secret-test-secret-test-secret-0000", PROVIDER_KEY_SECRET: "test-provider-key-secret-0000000000" };
  it("both or neither; an origin alone on another host; its own secret of 32 characters or more; the secret is one of the service's", () => {
    expect(loadConfig(base).admin).toBeNull();
    expect(loadConfig({ ...base, ADMIN_ORIGIN: "", ADMIN_AUTH_SECRET: "" }).admin).toBeNull();
    expect(loadConfig({ ...base, ...ADMIN_ENV }).admin).toEqual({ origin: ADMIN, authSecret: ADMIN_ENV.ADMIN_AUTH_SECRET });
    expect(loadConfig({ ...base, ...ADMIN_ENV, ADMIN_ORIGIN: `${ADMIN}/` }).admin?.origin).toBe(ADMIN);
    expect(() => loadConfig({ ...base, ADMIN_AUTH_SECRET: ADMIN_ENV.ADMIN_AUTH_SECRET })).toThrow(/ADMIN_ORIGIN is not/);
    expect(() => loadConfig({ ...base, ADMIN_ORIGIN: ADMIN })).toThrow(/ADMIN_AUTH_SECRET must be set/);
    expect(() => loadConfig({ ...base, ADMIN_ORIGIN: ADMIN, ADMIN_AUTH_SECRET: "short" })).toThrow(/at least 32/);
    expect(() => loadConfig({ ...base, ADMIN_ORIGIN: ADMIN, ADMIN_AUTH_SECRET: base.AUTH_SECRET })).toThrow(/must not be AUTH_SECRET/);
    expect(() => loadConfig({ ...base, ...ADMIN_ENV, ADMIN_ORIGIN: "http://localhost:5173" })).toThrow(/another host/);
    for (const bad of [`${ADMIN}/admin`, `${ADMIN}?x=1`, "ftp://admin.example", "http://user:pw@admin.example", "not a url"]) {
      expect(() => loadConfig({ ...base, ...ADMIN_ENV, ADMIN_ORIGIN: bad }), bad).toThrow(/ADMIN_ORIGIN must be an origin/);
    }
    expect(SERVICE_SECRET_VARIABLES).toContain("ADMIN_AUTH_SECRET");
  });

  it("another HOST NAME, not just another port: a browser sends a host's cookies to every port of it", () => {
    // (Cookies ignore the port: the operators' session cookie of localhost:5174 would reach the people's site on localhost:5173.)
    expect(() => loadConfig({ ...base, ...ADMIN_ENV, ADMIN_ORIGIN: "http://localhost:5174" })).toThrow(/another host/);
    expect(() => loadConfig({ ...base, ...ADMIN_ENV, APP_ORIGIN: "https://haiyo.example", ADMIN_ORIGIN: "https://haiyo.example:8443" })).toThrow(/another host/);
  });

  it("https, except on this machine: over plain http the operators' cookies would not be Secure and a password would travel in the clear", () => {
    for (const bad of ["http://admin.example.org", "http://admin.example.org:8080", "http://203.0.113.7:5174", "http://localhost.example.org"]) {
      expect(() => loadConfig({ ...base, ...ADMIN_ENV, ADMIN_ORIGIN: bad }), bad).toThrow(/ADMIN_ORIGIN must be https/);
    }
    for (const ok of ["https://admin.example.org", "http://admin.localhost:5174", "http://127.0.0.1:5174", "http://[::1]:5174"]) {
      expect(loadConfig({ ...base, ...ADMIN_ENV, ADMIN_ORIGIN: ok }).admin?.origin, ok).toBe(ok);
    }
  });
});

describe("the admin host answers the back office only", () => {
  it("its routes and the operators' auth mount answer there; every people's route, file, the web client, the people's auth mount: 404", async () => {
    expect((await at(ADMIN_HOST, "GET", "/api/admin/session")).statusCode).toBe(401);
    expect((await at(ADMIN_HOST, "GET", "/api/admin/me")).statusCode).toBe(401);
    expect((await at(ADMIN_HOST, "POST", `${ADMIN_AUTH_BASE_PATH}/sign-in/email`, { origin: ADMIN, payload: { email: "x@example.test", password: "wrong-password-0" } })).statusCode).toBe(401);
    for (const [method, url] of [["GET", "/api/me"], ["GET", "/api/site"], ["GET", "/"], ["HEAD", "/"], ["GET", "/chats/x"], ["GET", "/assets/index-AbCdEfGh.js"], ["GET", "/index.html"], ["GET", "/.well-known/apple-app-site-association"], ["GET", "/api/ws?ticket=x"], ["OPTIONS", "/api/me"], ["GET", "/api/nothing"]] as const) {
      const res = await at(ADMIN_HOST, method, url);
      expect([method, url, res.statusCode]).toEqual([method, url, 404]);
      if (method !== "HEAD") expect(res.json()).toEqual(NOT_FOUND);
    }
    const peoplesAuth = await at(ADMIN_HOST, "POST", "/api/auth/sign-in/email", { origin: ADMIN, payload: { email: "x@example.test", password: "wrong-password-0" } });
    expect([peoplesAuth.statusCode, peoplesAuth.json()]).toEqual([404, NOT_FOUND]);
    expect((await at(ADMIN_HOST, "POST", "/api/register", { origin: ADMIN, payload: {} })).statusCode).toBe(404);
  });

  it("a write there needs Origin to be exactly ADMIN_ORIGIN: none, another, or the user site's is refused before anything", async () => {
    const body = { email: "x@example.test", password: "wrong-password-0" };
    expect(await at(ADMIN_HOST, "POST", `${ADMIN_AUTH_BASE_PATH}/sign-in/email`, { payload: body }).then((r) => [r.statusCode, r.json()])).toEqual([403, { error: "forbidden" }]);
    expect((await at(ADMIN_HOST, "POST", `${ADMIN_AUTH_BASE_PATH}/sign-in/email`, { origin: USER, payload: body })).statusCode).toBe(403);
    expect((await at(ADMIN_HOST, "POST", `${ADMIN_AUTH_BASE_PATH}/sign-in/email`, { origin: `${ADMIN}.evil.example`, payload: body })).statusCode).toBe(403);
    expect((await at(ADMIN_HOST, "POST", `${ADMIN_AUTH_BASE_PATH}/sign-in/email`, { origin: "null", payload: body })).statusCode).toBe(403);
    expect((await at(ADMIN_HOST, "POST", `${ADMIN_AUTH_BASE_PATH}/sign-in/email`, { origin: ADMIN, payload: body })).statusCode).toBe(401);
  });
});

describe("the user host answers the people's site only", () => {
  it("every back-office route is 404 there; the people's routes, files and auth answer as ever; a write keeps today's Origin rule", async () => {
    for (const [method, url] of [["GET", "/api/admin/session"], ["GET", "/api/admin/me"], ["POST", `${ADMIN_AUTH_BASE_PATH}/sign-in/email`], ["POST", `${ADMIN_AUTH_BASE_PATH}/sign-out`]] as const) {
      const res = await at(USER_HOST, method, url, { origin: USER, ...(method === "POST" ? { payload: {} } : {}) });
      expect([method, url, res.statusCode, res.json()]).toEqual([method, url, 404, NOT_FOUND]);
    }
    expect((await at(USER_HOST, "GET", "/api/site")).statusCode).toBe(200);
    expect((await at(USER_HOST, "GET", "/")).body).toContain("people");
    expect((await at(USER_HOST, "GET", "/assets/index-AbCdEfGh.js")).statusCode).toBe(200);
    // No Origin passes on the user host, as before; the admin's Origin there is another site's.
    const body = { email: "x@example.test", password: "wrong-password-0" };
    expect((await at(USER_HOST, "POST", "/api/auth/sign-in/email", { payload: body })).statusCode).toBe(401);
    expect((await at(USER_HOST, "POST", "/api/auth/sign-in/email", { origin: USER, payload: body })).statusCode).toBe(401);
    expect((await at(USER_HOST, "POST", "/api/auth/sign-in/email", { origin: ADMIN, payload: body })).statusCode).toBe(403);
  });

  it("a person's session works on the user host and is nothing on the admin host", async () => {
    const person = await signUp(onUserHost(), "hosts_person");
    expect((await at(USER_HOST, "GET", "/api/me", { cookie: person.cookie })).statusCode).toBe(200);
    expect((await at(ADMIN_HOST, "GET", "/api/me", { cookie: person.cookie })).statusCode).toBe(404);
    expect((await at(ADMIN_HOST, "GET", "/api/admin/session", { cookie: person.cookie })).statusCode).toBe(401);
  });
});

describe("any other host", () => {
  it("only GET and HEAD /api/health answer (the image's HEALTHCHECK calls 127.0.0.1); everything else, Railway's alias included, is 404", async () => {
    for (const host of ["127.0.0.1:3000", "something.up.railway.app", "localhost", "LOCALHOST:5173.evil", ""]) {
      expect([host, (await at(host, "GET", "/api/health")).statusCode]).toEqual([host, 200]);
      expect([host, (await at(host, "HEAD", "/api/health")).statusCode]).toEqual([host, 200]);
      for (const [method, url] of [["GET", "/"], ["GET", "/api/site"], ["GET", "/api/admin/session"], ["POST", "/api/auth/sign-in/email"], ["OPTIONS", "/api/health"], ["POST", "/api/health"]] as const) {
        const res = await at(host, method, url, method === "POST" ? { payload: {} } : {});
        expect([host, method, url, res.statusCode]).toEqual([host, method, url, 404]);
      }
    }
    // The hosts are compared case-insensitively, as DNS names are.
    expect((await at("LocalHost:5173", "GET", "/api/site")).statusCode).toBe(200);
    expect((await at("ADMIN.localhost:5174", "GET", "/api/admin/session")).statusCode).toBe(401);
  });
});

/** A path for a route pattern: every parameter a valid-looking id, a wildcard a word. */
const sample = (url: string) => url.replace(/:[A-Za-z]+/g, "00000000-0000-4000-8000-000000000000").replace(/\*/g, "x");

describe("contract: no route answers on the other host", () => {
  it("every registered route, each method, on the other host: 404 not_found before any handler (the route list walked, nothing hand-picked)", async () => {
    const admin = app.routeList.filter((r) => r.url.startsWith("/api/admin"));
    const people = app.routeList.filter((r) => !r.url.startsWith("/api/admin") && r.url !== "/api/health");
    expect(admin.length).toBeGreaterThanOrEqual(3);
    expect(people.length).toBeGreaterThan(30);
    for (const r of admin) {
      const res = await at(USER_HOST, r.method as never, sample(r.url), { origin: USER, ...(r.method === "GET" || r.method === "HEAD" ? {} : { payload: {} }) });
      expect([r.method, r.url, res.statusCode]).toEqual([r.method, r.url, 404]);
    }
    for (const r of people) {
      const res = await at(ADMIN_HOST, r.method as never, sample(r.url), { origin: ADMIN, ...(r.method === "GET" || r.method === "HEAD" ? {} : { payload: {} }) });
      expect([r.method, r.url, res.statusCode]).toEqual([r.method, r.url, 404]);
    }
  });

  it("the WebSocket upgrade: refused on the admin host (404, no handshake), accepted on the user host", async () => {
    const person = await signUp(onUserHost(), "hosts_ws");
    try {
      const refused = await tryConnect(app, { ticket: await issueTicket(onUserHost(), person), origin: ADMIN, headers: { host: ADMIN_HOST } });
      expect(refused).toEqual({ status: 404 });
      // (The refused upgrade's socket is closed by the server, not left open: the app's close at the file's end would wait for it.)
      const accepted = await tryConnect(app, { ticket: await issueTicket(onUserHost(), person), origin: USER, headers: { host: USER_HOST } });
      expect("socket" in accepted).toBe(true);
    } finally {
      await closeAllSockets();
    }
  });
});

describe("the user host is the same with the back office as without it", () => {
  let plain: FastifyInstance;
  beforeAll(async () => {
    plain = await buildApp({ config: { ...app.deps.config, admin: null }, db: app.deps.db }, { answerFloor: NO_ANSWER_FLOOR, agentWorker: false, mail: { sender: false }, heartbeat: false, pushTimer: false, noteJudgeTimer: false, errandsSweepTimer: false });
    await plain.ready();
  });
  afterAll(async () => {
    await plain?.close();
  });

  it("a set of people's requests on the user host: the same status, headers and body from both", async () => {
    const requests: Array<[string, string, unknown?, string?]> = [
      ["GET", "/api/health"],
      ["GET", "/api/site"],
      ["GET", "/api/me"],
      ["GET", "/"],
      ["GET", "/chats/a"],
      ["GET", "/assets/index-AbCdEfGh.js"],
      ["GET", "/assets/nope-AbCdEfGh.js"],
      ["GET", "/api/nothing"],
      ["POST", "/api/auth/sign-in/email", { email: "nobody@example.test", password: "wrong-password-0" }],
      ["POST", "/api/auth/sign-in/email", { email: "nobody@example.test", password: "wrong-password-0" }, USER],
      ["POST", "/api/auth/sign-in/email", { email: "nobody@example.test", password: "wrong-password-0" }, "http://evil.example"],
      ["POST", "/api/register", {}],
    ];
    // (Not a date, an ETag, a file time, nor the limiter's counters: each app counts the requests it has had.)
    const strip = (h: Record<string, unknown>) => Object.fromEntries(Object.entries(h).filter(([k]) => !["date", "etag", "last-modified", "connection", "keep-alive"].includes(k) && !k.startsWith("x-ratelimit-")));
    for (const [method, url, payload, origin] of requests) {
      const opts = { method: method as "GET", url, headers: { host: USER_HOST, ...(origin ? { origin } : {}) }, ...(payload === undefined ? {} : { payload: payload as object }) };
      const [a, b] = [await app.inject(opts), await plain.inject(opts)];
      expect({ url, status: a.statusCode, headers: strip(a.headers), body: a.body }).toEqual({ url, status: b.statusCode, headers: strip(b.headers), body: b.body });
    }
  });
});

describe("README: the back office's route table is what the app serves with ADMIN_ORIGIN set", () => {
  it("every admin route and every operator auth endpoint, and nothing else", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const section = readme.slice(readme.indexOf("## Back office"), readme.indexOf("## Deployment"));
    const documented = [...section.matchAll(/^\| `([A-Z]+) (\/api\/admin[^`\s]*)`/gm)].map((m) => `${m[1]} ${m[2]}`).sort();
    const served = [
      ...app.routeList.filter((r) => r.url.startsWith("/api/admin") && !r.derived && r.url !== `${ADMIN_AUTH_BASE_PATH}/*`).map((r) => `${r.method} ${r.url}`),
      ...ADMIN_AUTH_ENDPOINTS.map((e) => e.replace(" ", ` ${ADMIN_AUTH_BASE_PATH}`)),
    ].sort();
    expect(documented).toEqual(served);
  });
});

