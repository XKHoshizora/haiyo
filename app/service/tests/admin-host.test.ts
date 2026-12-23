import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { ADMIN_AUTH_BASE_PATH } from "../src/admin/auth.ts";
import { ADMIN_CSP } from "../src/admin/files.ts";
import { ADMIN_AUTH_ENDPOINTS } from "../src/admin/routes.ts";
import { SERVICE_SECRET_VARIABLES, loadConfig, type Config } from "../src/config.ts";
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

// (`ADMIN_DIST` empty, i.e. unset, whatever the machine's environment says: this app has no admin build; the files' own apps are below.)
const { app } = useApp({ agentWorker: false, env: { ...ADMIN_ENV, WEB_DIST: dist, ADMIN_DIST: "" } });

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

describe("configuration: APP_ORIGIN", () => {
  const base = { DATABASE_URL: "postgres://x", AUTH_SECRET: "test-secret-test-secret-test-secret-0000", PROVIDER_KEY_SECRET: "test-provider-key-secret-0000000000" };
  it("is kept as an origin, a closing slash dropped (links are glued onto it); a path, a query or credentials stop the start, as ADMIN_ORIGIN's do", () => {
    for (const given of ["https://haiyo.example", "https://haiyo.example/", "https://haiyo.example:8443/", "http://localhost:5173"]) {
      expect(loadConfig({ ...base, APP_ORIGIN: given }).appOrigin).toBe(given.replace(/\/$/, ""));
    }
    // Capitals and the scheme's own port are the same address, kept as a browser writes it in `Origin`.
    expect(loadConfig({ ...base, APP_ORIGIN: "https://Haiyo.Example:443" }).appOrigin).toBe("https://haiyo.example");
    for (const bad of ["https://haiyo.example/app", "https://haiyo.example?x=1", "https://user:pw@haiyo.example", "ftp://haiyo.example", "not a url", ""]) {
      expect(() => loadConfig({ ...base, APP_ORIGIN: bad }), bad).toThrow(/APP_ORIGIN must be an origin/);
    }
  });
});

describe("configuration: ADMIN_ORIGIN and ADMIN_AUTH_SECRET", () => {
  const base = { DATABASE_URL: "postgres://x", APP_ORIGIN: USER, AUTH_SECRET: "test-secret-test-secret-test-secret-0000", PROVIDER_KEY_SECRET: "test-provider-key-secret-0000000000" };
  it("both or neither; an origin alone on another host; its own secret of 32 characters or more; the secret is one of the service's", () => {
    expect(loadConfig(base).admin).toBeNull();
    expect(loadConfig({ ...base, ADMIN_ORIGIN: "", ADMIN_AUTH_SECRET: "" }).admin).toBeNull();
    expect(loadConfig({ ...base, ...ADMIN_ENV }).admin).toEqual({ origin: ADMIN, authSecret: ADMIN_ENV.ADMIN_AUTH_SECRET });
    expect(loadConfig({ ...base, ...ADMIN_ENV, ADMIN_ORIGIN: `${ADMIN}/` }).admin?.origin).toBe(ADMIN);
    expect(loadConfig({ ...base, ...ADMIN_ENV, ADMIN_ORIGIN: "https://Admin.Example.org:443" }).admin?.origin).toBe("https://admin.example.org");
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

  it("ADMIN_DIST: unset or empty is none; a relative directory is made absolute", () => {
    expect(loadConfig({ ...base, ...ADMIN_ENV }).adminDist).toBeUndefined();
    expect(loadConfig({ ...base, ...ADMIN_ENV, ADMIN_DIST: "" }).adminDist).toBeUndefined();
    expect(path.isAbsolute(loadConfig({ ...base, ...ADMIN_ENV, ADMIN_DIST: "./some/admin" }).adminDist!)).toBe(true);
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

/**
 * The admin app's files (task A4, src/admin/files.ts): a tiny fake build of `app/admin` in a temporary directory (`ADMIN_DIST`), never the
 * real one. Every name in it differs from the people's build above, so a file answered on the wrong host would show.
 */
const adminDist = path.join(outer, "admin-dist");
mkdirSync(path.join(adminDist, "assets"), { recursive: true });
writeFileSync(path.join(adminDist, "index.html"), "<!doctype html><title>back office</title>");
writeFileSync(path.join(adminDist, "assets", "index-QwErTyUi.js"), "console.log('admin')");
writeFileSync(path.join(adminDist, "admin-notes.txt"), "admin only");
writeFileSync(path.join(dist, "people-notes.txt"), "people only");
/** A directory with no build in it (`ADMIN_DIST` set, the admin app not built). */
const emptyDist = path.join(outer, "admin-empty");
mkdirSync(emptyDist, { recursive: true });

/** Another app on the same database, with `config` changed: as the file's app is built (the harness's options), its own pools. */
const buildWith = async (change: Partial<Config>): Promise<FastifyInstance> => {
  const built = await buildApp({ config: { ...app.deps.config, ...change }, db: app.deps.db }, { answerFloor: NO_ANSWER_FLOOR, agentWorker: false, mail: { sender: false }, heartbeat: false, pushTimer: false, noteJudgeTimer: false, errandsSweepTimer: false });
  await built.ready();
  return built;
};
const injectAt = (target: FastifyInstance, host: string, method: "GET" | "HEAD" | "POST", url: string, extra: { origin?: string; payload?: unknown } = {}) =>
  target.inject({ method, url, headers: { host, ...(extra.origin ? { origin: extra.origin } : {}) }, ...(extra.payload === undefined ? {} : { payload: extra.payload as object }) });

describe("the admin app's files: on the admin host only", () => {
  let files: FastifyInstance;
  beforeAll(async () => {
    files = await buildWith({ adminDist });
  });
  afterAll(async () => {
    await files?.close();
  });

  it("the admin host: / and any deep page are the admin index.html, with the admin CSP, never cached for good", async () => {
    for (const [method, url] of [["GET", "/"], ["GET", "/invites"], ["GET", "/people/00000000-0000-4000-8000-000000000000/ledger"], ["GET", "/setup-password?token=x"], ["HEAD", "/"]] as const) {
      const res = await injectAt(files, ADMIN_HOST, method, url);
      expect([method, url, res.statusCode]).toEqual([method, url, 200]);
      if (method === "GET") expect(res.body).toContain("back office");
      if (method === "GET") expect(res.headers["content-type"]).toMatch(/^text\/html/);
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(res.headers["content-security-policy"]).toBe(ADMIN_CSP);
      expect(res.headers["x-frame-options"]).toBe("DENY");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
    }
    // The CSP itself: stricter than the people's — no inline script, no worker, no frame, nothing to connect to but its own host.
    const csp = ADMIN_CSP.split("; ");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("worker-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(ADMIN_CSP).not.toMatch(/script-src[^;]*'unsafe-(inline|eval)'/);
    expect(ADMIN_CSP).not.toMatch(/wss?:/);
    // (The ADMIN case of the host is the same host.)
    expect((await injectAt(files, "ADMIN.localhost:5174", "GET", "/invites")).body).toContain("back office");
  });

  it("a hashed bundle is cached for a year; another file revalidates; a missing one is a JSON 404, never the page", async () => {
    const bundle = await injectAt(files, ADMIN_HOST, "GET", "/assets/index-QwErTyUi.js");
    expect([bundle.statusCode, bundle.body]).toEqual([200, "console.log('admin')"]);
    expect(bundle.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(bundle.headers["content-security-policy"]).toBe(ADMIN_CSP);
    const plainFile = await injectAt(files, ADMIN_HOST, "GET", "/admin-notes.txt");
    expect([plainFile.statusCode, plainFile.headers["cache-control"]]).toEqual([200, "no-cache"]);
    // (Traversal and dotfiles are the people's rules, the same code: tests/web-client.test.ts.)
    for (const url of ["/assets/gone-QwErTyUi.js", "/favicon.ico", "/.env", "/assets/x/.hidden.js"]) {
      const res = await injectAt(files, ADMIN_HOST, "GET", url);
      expect([url, res.statusCode, res.json()]).toEqual([url, 404, NOT_FOUND]);
    }
  });

  it("the admin API answers as before beside it; an unknown /api path stays a JSON 404, never the page", async () => {
    expect((await injectAt(files, ADMIN_HOST, "GET", "/api/admin/session")).statusCode).toBe(401);
    expect((await injectAt(files, ADMIN_HOST, "POST", `${ADMIN_AUTH_BASE_PATH}/sign-in/email`, { origin: ADMIN, payload: { email: "x@example.test", password: "wrong-password-0" } })).statusCode).toBe(401);
    for (const url of ["/api/admin/nothing", "/api/nothing", "/api", "/api/me", "/api/site", "/api/ws?ticket=x"]) {
      const res = await injectAt(files, ADMIN_HOST, "GET", url);
      expect([url, res.statusCode, res.json()]).toEqual([url, 404, NOT_FOUND]);
    }
  });

  it("nothing of the people's app on the admin host: its bundle, its files, Apple's file are 404 there", async () => {
    for (const url of ["/assets/index-AbCdEfGh.js", "/people-notes.txt", "/.well-known/apple-app-site-association"]) {
      const res = await injectAt(files, ADMIN_HOST, "GET", url);
      expect([url, res.statusCode, res.json()]).toEqual([url, 404, NOT_FOUND]);
    }
  });

  it("nothing of the admin app on the people's host: they get the people's app, and the admin files are 404 there", async () => {
    for (const url of ["/", "/invites", "/chats/x"]) {
      const res = await injectAt(files, USER_HOST, "GET", url);
      expect([url, res.statusCode]).toEqual([url, 200]);
      expect(res.body).toContain("people");
      expect(res.body).not.toContain("back office");
      expect(res.headers["content-security-policy"]).not.toBe(ADMIN_CSP);
    }
    for (const url of ["/assets/index-QwErTyUi.js", "/admin-notes.txt"]) {
      expect([url, (await injectAt(files, USER_HOST, "GET", url)).statusCode]).toEqual([url, 404]);
    }
  });

  it("on any other host neither app answers (Railway's alias included)", async () => {
    for (const host of ["something.up.railway.app", "127.0.0.1:3000", "admin.localhost:5174.evil", "admin.localhost"]) {
      for (const url of ["/", "/assets/index-QwErTyUi.js", "/assets/index-AbCdEfGh.js"]) {
        const res = await injectAt(files, host, "GET", url);
        expect([host, url, res.statusCode, res.json()]).toEqual([host, url, 404, NOT_FOUND]);
      }
    }
  });

  it("the people's host answers the same with the admin files as without them", async () => {
    // (Not a date, an ETag, a file time, nor the limiter's counters.)
    const strip = (h: Record<string, unknown>) => Object.fromEntries(Object.entries(h).filter(([k]) => !["date", "etag", "last-modified", "connection", "keep-alive"].includes(k) && !k.startsWith("x-ratelimit-")));
    for (const [method, url] of [["GET", "/"], ["HEAD", "/"], ["GET", "/chats/a"], ["GET", "/assets/index-AbCdEfGh.js"], ["GET", "/assets/index-QwErTyUi.js"], ["GET", "/api/site"], ["GET", "/api/nothing"]] as const) {
      const [a, b] = [await injectAt(files, USER_HOST, method, url), await injectAt(app, USER_HOST, method, url)];
      expect({ url, status: a.statusCode, headers: strip(a.headers), body: a.body }).toEqual({ url, status: b.statusCode, headers: strip(b.headers), body: b.body });
    }
  });
});

describe("the admin app not built: the admin host serves the API alone", () => {
  let unbuilt: FastifyInstance;
  beforeAll(async () => {
    // ADMIN_DIST names a directory without index.html (the build is missing): the service starts all the same.
    unbuilt = await buildWith({ adminDist: emptyDist });
  });
  afterAll(async () => {
    await unbuilt?.close();
  });

  it("pages and files are 404 there; the admin API and the people's site answer as ever", async () => {
    for (const url of ["/", "/invites", "/index.html", "/assets/index-QwErTyUi.js"]) {
      const res = await injectAt(unbuilt, ADMIN_HOST, "GET", url);
      expect([url, res.statusCode, res.json()]).toEqual([url, 404, NOT_FOUND]);
    }
    expect((await injectAt(unbuilt, ADMIN_HOST, "GET", "/api/admin/session")).statusCode).toBe(401);
    expect((await injectAt(unbuilt, USER_HOST, "GET", "/")).body).toContain("people");
    // (The file's own app, ADMIN_DIST unset, is the same: its admin host answers no page either — "the admin host answers the back office only".)
  });
});

describe("ADMIN_ORIGIN unset: ADMIN_DIST changes nothing", () => {
  let withDist: FastifyInstance;
  let without: FastifyInstance;
  beforeAll(async () => {
    withDist = await buildWith({ admin: null, adminDist });
    without = await buildWith({ admin: null });
  });
  afterAll(async () => {
    await withDist?.close();
    await without?.close();
  });

  it("every host, the admin one included, gets the same answers as with no ADMIN_DIST: never an admin file", async () => {
    const strip = (h: Record<string, unknown>) => Object.fromEntries(Object.entries(h).filter(([k]) => !["date", "etag", "last-modified", "connection", "keep-alive"].includes(k) && !k.startsWith("x-ratelimit-")));
    for (const host of [USER_HOST, ADMIN_HOST, "unknown.example"]) {
      for (const [method, url] of [["GET", "/"], ["HEAD", "/"], ["GET", "/invites"], ["GET", "/assets/index-QwErTyUi.js"], ["GET", "/admin-notes.txt"], ["GET", "/assets/index-AbCdEfGh.js"], ["GET", "/api/admin/session"]] as const) {
        const [a, b] = [await injectAt(withDist, host, method, url), await injectAt(without, host, method, url)];
        expect({ host, url, status: a.statusCode, headers: strip(a.headers), body: a.body }).toEqual({ host, url, status: b.statusCode, headers: strip(b.headers), body: b.body });
        expect(a.body).not.toContain("back office");
      }
    }
  });
});

describe("README: the back office's route table is what the app serves with ADMIN_ORIGIN set, and nothing of it without", () => {
  /** The rows of the README's back-office table, `METHOD /path` (sorted). */
  const documented = () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const section = readme.slice(readme.indexOf("## Back office"), readme.indexOf("## Deployment"));
    return [...section.matchAll(/^\| `([A-Z]+) (\/api\/admin[^`\s]*)`/gm)].map((m) => `${m[1]} ${m[2]}`).sort();
  };
  const declared = (target: FastifyInstance) => target.routeList.filter((r) => !r.derived).map((r) => `${r.method} ${r.url}`);

  it("every admin route and every operator auth endpoint, and nothing else", () => {
    const served = [
      ...app.routeList.filter((r) => r.url.startsWith("/api/admin") && !r.derived && r.url !== `${ADMIN_AUTH_BASE_PATH}/*`).map((r) => `${r.method} ${r.url}`),
      ...ADMIN_AUTH_ENDPOINTS.map((e) => e.replace(" ", ` ${ADMIN_AUTH_BASE_PATH}`)),
    ].sort();
    expect(documented()).toEqual(served);
  });

  it("without ADMIN_ORIGIN not one row of the table is a route (the report queue and its material included)", async () => {
    const plain = await buildWith({ admin: null });
    try {
      const rows = documented();
      expect(rows).toEqual(expect.arrayContaining(["GET /api/admin/operators", "GET /api/admin/reports", "GET /api/admin/reports/:id/material", "GET /api/admin/reports/:id/picture"]));
      expect(declared(plain).filter((r) => r.includes("/api/admin"))).toEqual([]);
      expect(rows.filter((r) => declared(plain).includes(r))).toEqual([]);
    } finally {
      await plain.close();
    }
  });
});

