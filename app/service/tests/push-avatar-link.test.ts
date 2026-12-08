import { describe, expect, test } from "vitest";
import { AVATAR_LINK_PATH, avatarLink, avatarLinkExpiry, signAvatarLink } from "../src/push/avatar-link.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { jpegOf, plainPng, pngOf, webpOf } from "./helpers/images.ts";
import sharp from "sharp";

/**
 * NOTIF-AV: the signed avatar link (push/avatar-link.ts) — what a push's `from.avatar` / `group.avatar` point at. Anyone holding a link
 * that is valid gets the subject's CURRENT custom picture, without a cookie; a link that is expired, altered in any field, or no longer
 * the picture it was signed for (changed, removed, the Agent deleted, the group closed) is the plain 404 of a path that is not there.
 */

const ORIGIN = "https://haiyo.example";
const lines: string[] = [];
const { app, db } = useApp({ config: { appOrigin: ORIGIN }, logStream: { write: (l) => void lines.push(l) } });
const NOT_FOUND = { error: "not_found" };

/** A picture that decodes (helpers/agents.ts `PNG` is a header only: the link now converts what it serves, NOTIF-AV2). */
const PNG = await plainPng(8, 8);
const putAvatar = async (who: Actor, url: string, body: Buffer = PNG) =>
  expect((await app.inject({ method: "PUT", url, headers: { cookie: who.cookie, "content-type": "image/png" }, payload: body })).statusCode).toBe(200);
const keyOf = async (id: string) => (await db.query<{ avatar_key: string | null }>("select avatar_key from principals where id = $1", [id])).rows[0]?.avatar_key ?? null;
const groupKeyOf = async (id: string) => (await db.query<{ avatar_key: string | null }>("select avatar_key from conversations where id = $1", [id])).rows[0]?.avatar_key ?? null;
const secret = () => app.deps.config.authSecret;
const get = (path: string, headers: Record<string, string> = {}) => app.inject({ method: "GET", url: path, headers });
const pathOf = (url: string) => url.slice(ORIGIN.length);
const link = (kind: "p" | "g", id: string, key: string, now = Date.now()) => avatarLink(ORIGIN, secret(), kind, id, key, now);
const expectGone = async (path: string) => {
  const r = await get(path);
  expect(r.statusCode).toBe(404);
  expect(JSON.parse(r.body)).toEqual(NOT_FOUND);
  expect(r.headers["set-cookie"]).toBeUndefined();
};

describe("its shape", () => {
  test("https on the site's own origin; nothing but the kind, an opaque id, the expiry and the signature; 48 hours or more, a day's links alike", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const now = Date.UTC(2026, 11, 6, 10, 30);
    const url = link("p", id, "avatar-abc", now);
    expect(url).toMatch(new RegExp(`^${ORIGIN}${AVATAR_LINK_PATH}/p/${id}/(\\d+)/[A-Za-z0-9_-]{43}$`));
    expect(url).not.toContain("avatar-abc");
    const exp = avatarLinkExpiry(now);
    expect(exp * 1000 - now).toBeGreaterThanOrEqual(48 * 3600_000);
    expect(exp * 1000 - now).toBeLessThanOrEqual(72 * 3600_000);
    // The same link all day (the phone can keep the picture); the next day another.
    expect(link("p", id, "avatar-abc", now + 3600_000)).toBe(url);
    // The signature covers the kind, the id, the picture and the expiry.
    const sig = (k: string, i: string, key: string, e: number) => signAvatarLink(secret(), k as "p", i, key, e);
    const base = sig("p", id, "avatar-abc", exp);
    for (const other of [sig("g", id, "avatar-abc", exp), sig("p", "00000000-0000-4000-8000-000000000002", "avatar-abc", exp), sig("p", id, "avatar-abd", exp), sig("p", id, "avatar-abc", exp + 1)]) expect(other).not.toBe(base);
    expect(signAvatarLink("another secret", "p", id, "avatar-abc", exp)).not.toBe(base);
  });
});

describe("a valid link", () => {
  test("serves the current picture without a cookie: its type, nosniff, private caching no longer than the link lasts, no cookie set", async () => {
    const a = await signUp(app, "nl_valid");
    await putAvatar(a, "/api/me/avatar");
    const url = link("p", a.id, (await keyOf(a.id))!);
    const r = await get(pathOf(url));
    expect(r.statusCode).toBe(200);
    // NOTIF-AV2: always the contract's JPEG, converted from what is stored (tests/push-avatar-convert.test.ts).
    expect(r.headers["content-type"]).toBe("image/jpeg");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["set-cookie"]).toBeUndefined();
    expect(r.rawPayload.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))).toBe(true);
    const maxAge = Number(/^private, max-age=(\d+)$/.exec(String(r.headers["cache-control"]))![1]);
    const exp = Number(url.split("/").at(-2));
    expect(maxAge).toBeGreaterThan(0);
    expect(maxAge).toBeLessThanOrEqual(exp - Math.floor(Date.now() / 1000) + 1);
    // A JPEG is served as a JPEG; HEAD answers the same headers.
    await putAvatar(a, "/api/me/avatar", await sharp({ create: { width: 64, height: 64, channels: 3, background: "#808080" } }).jpeg().toBuffer());
    const jpeg = await get(pathOf(link("p", a.id, (await keyOf(a.id))!)));
    expect([jpeg.statusCode, jpeg.headers["content-type"]]).toEqual([200, "image/jpeg"]);
    const head = await app.inject({ method: "HEAD", url: pathOf(link("p", a.id, (await keyOf(a.id))!)) });
    expect([head.statusCode, head.headers["content-type"]]).toEqual([200, "image/jpeg"]);
  });

  test("an Agent's and a group's picture", async () => {
    const owner = await signUp(app, "nl_kinds_o");
    const agent = (await mustCreateAgent(app, owner, { handle: "nlkindsbot", name: "Bot" })) as { id: string };
    await putAvatar(owner, `/api/agents/${agent.id}/avatar`);
    expect((await get(pathOf(link("p", agent.id, (await keyOf(agent.id))!)))).statusCode).toBe(200);
    const g = await group(app, owner, "nl_g", [await signUp(app, "nl_kinds_b"), await signUp(app, "nl_kinds_c")]);
    await putAvatar(owner, `/api/conversations/${g}/avatar`);
    expect((await get(pathOf(link("g", g, (await groupKeyOf(g))!)))).statusCode).toBe(200);
    // A group's link is not a principal's, nor the other way round.
    await expectGone(pathOf(link("p", g, (await groupKeyOf(g))!)));
    await expectGone(pathOf(link("g", agent.id, (await keyOf(agent.id))!)));
  });
});

describe("a link that does not serve", () => {
  test("expired", async () => {
    const a = await signUp(app, "nl_expired");
    await putAvatar(a, "/api/me/avatar");
    const key = (await keyOf(a.id))!;
    const exp = Math.floor(Date.now() / 1000) - 1;
    await expectGone(`${AVATAR_LINK_PATH}/p/${a.id}/${exp}/${signAvatarLink(secret(), "p", a.id, key, exp)}`);
  });

  test("altered in any field: the kind, the id, the expiry, the signature", async () => {
    const a = await signUp(app, "nl_tamper_a");
    const b = await signUp(app, "nl_tamper_b");
    await putAvatar(a, "/api/me/avatar");
    await putAvatar(b, "/api/me/avatar");
    const path = pathOf(link("p", a.id, (await keyOf(a.id))!));
    expect((await get(path)).statusCode).toBe(200);
    const [, , , , kind, id, exp, sig] = path.split("/");
    expect(kind).toBe("p");
    const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const flip = (s: string) => `${s.slice(0, -1)}${s.at(-1) === "A" ? "B" : "A"}`;
    for (const altered of [
      `${AVATAR_LINK_PATH}/g/${id}/${exp}/${sig}`,
      `${AVATAR_LINK_PATH}/x/${id}/${exp}/${sig}`,
      `${AVATAR_LINK_PATH}/p/${b.id}/${exp}/${sig}`,
      `${AVATAR_LINK_PATH}/p/${id!.toUpperCase()}x/${exp}/${sig}`,
      `${AVATAR_LINK_PATH}/p/not-an-id/${exp}/${sig}`,
      `${AVATAR_LINK_PATH}/p/${id}/${Number(exp) + 1}/${sig}`,
      `${AVATAR_LINK_PATH}/p/${id}/${Number(exp) - 86400}/${sig}`,
      `${AVATAR_LINK_PATH}/p/${id}/1e12/${sig}`,
      `${AVATAR_LINK_PATH}/p/${id}/${exp}/${flip(sig!)}`,
      // every other spelling of the same 32 bytes (the last character carries two unused bits) is not the link either
      ...[1, 2, 3].map((d) => `${AVATAR_LINK_PATH}/p/${id}/${exp}/${sig!.slice(0, -1)}${B64[(B64.indexOf(sig!.at(-1)!) & ~3) | ((B64.indexOf(sig!.at(-1)!) + d) & 3)]}`),
      `${AVATAR_LINK_PATH}/p/${id}/${exp}/${sig!.slice(0, 42)}`,
      `${AVATAR_LINK_PATH}/p/${id}/${exp}/${sig}A`,
      `${AVATAR_LINK_PATH}/p/${id}/${exp}/`,
      `${AVATAR_LINK_PATH}/p/${id}/${exp}`,
    ])
      await expectGone(altered);
  });

  test("a size asked for, or anything else added: there is no size to ask for", async () => {
    const a = await signUp(app, "nl_size");
    await putAvatar(a, "/api/me/avatar");
    const path = pathOf(link("p", a.id, (await keyOf(a.id))!));
    for (const altered of [`${path}?size=1024`, `${path}?s=64`, `${path}/1024`, `${path}/512`]) await expectGone(altered);
  });

  test("the avatar changed: the old link stops, the new one serves; removed: stops", async () => {
    const a = await signUp(app, "nl_changed");
    await putAvatar(a, "/api/me/avatar");
    const old = pathOf(link("p", a.id, (await keyOf(a.id))!));
    await putAvatar(a, "/api/me/avatar", await plainPng(32, 32));
    await expectGone(old);
    const fresh = pathOf(link("p", a.id, (await keyOf(a.id))!));
    expect((await get(fresh)).statusCode).toBe(200);
    await db.query("update principals set avatar_key = null, avatar_version = avatar_version + 1 where id = $1", [a.id]);
    await expectGone(fresh);

    const owner = await signUp(app, "nl_changed_o");
    const g = await group(app, owner, "nl_g2", [await signUp(app, "nl_changed_b"), await signUp(app, "nl_changed_c")]);
    await putAvatar(owner, `/api/conversations/${g}/avatar`);
    const gl = pathOf(link("g", g, (await groupKeyOf(g))!));
    expect((await get(gl)).statusCode).toBe(200);
    expect((await api(app, owner, "DELETE", `/api/conversations/${g}/avatar`)).status).toBe(200);
    await expectGone(gl);
  });

  test("the subject deleted: an Agent deleted, an account removed", async () => {
    const owner = await signUp(app, "nl_deleted_o");
    const agent = (await mustCreateAgent(app, owner, { handle: "nldeletedbot", name: "Bot" })) as { id: string };
    await putAvatar(owner, `/api/agents/${agent.id}/avatar`);
    const al = pathOf(link("p", agent.id, (await keyOf(agent.id))!));
    expect((await get(al)).statusCode).toBe(200);
    expect((await api(app, owner, "DELETE", `/api/agents/${agent.id}`)).status).toBe(200);
    await expectGone(al);

    const gone = await signUp(app, "nl_deleted_p");
    await putAvatar(gone, "/api/me/avatar");
    const pl = pathOf(link("p", gone.id, (await keyOf(gone.id))!));
    expect((await get(pl)).statusCode).toBe(200);
    await db.query("delete from principals where id = $1", [gone.id]);
    await expectGone(pl);
  });

  test("a picture that cannot be decoded (only its header: no pixels behind it, of any type): not served", async () => {
    const a = await signUp(app, "nl_unfit");
    for (const picture of [pngOf(512, 512), jpegOf(64, 64), webpOf(64, 64)]) {
      await putAvatar(a, "/api/me/avatar", picture);
      await expectGone(pathOf(link("p", a.id, (await keyOf(a.id))!)));
    }
  });

  test("a cookie changes nothing; the link with its signature is never logged", async () => {
    const a = await signUp(app, "nl_cookie");
    await putAvatar(a, "/api/me/avatar");
    const path = pathOf(link("p", a.id, (await keyOf(a.id))!));
    lines.length = 0;
    const withCookie = await get(path, { cookie: a.cookie });
    const without = await get(path);
    expect([withCookie.statusCode, without.statusCode]).toEqual([200, 200]);
    expect(withCookie.rawPayload.equals(without.rawPayload)).toBe(true);
    expect(withCookie.headers["set-cookie"]).toBeUndefined();
    await expectGone(`${path.slice(0, -2)}xx`);
    const sig = path.split("/").at(-1)!;
    expect(lines.join("\n")).not.toContain(sig);
    expect(lines.join("\n")).not.toContain(sig.slice(0, -2));
  });
});

