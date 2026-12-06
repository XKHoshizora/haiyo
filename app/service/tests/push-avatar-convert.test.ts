import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { describe, expect, test } from "vitest";
import { reencodeImage } from "../src/attachments/reencode.ts";
import { avatarLink, PUSH_AVATAR_MAX_BYTES, pushPictures } from "../src/push/avatar-link.ts";
import { group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { GPS_MARK, jpegWithGps, meanColour, plainPng, pngClaiming } from "./helpers/images.ts";

/**
 * NOTIF-AV2: the signed avatar link serves ANY stored custom picture (a person's, an Agent's, a group's) as the contract's square JPEG of
 * at most 512 px, converted through attachments/reencode.ts (first frame, upright, no metadata) and cached by blob key; a picture that
 * cannot be decoded is the link's 404.
 */

const ORIGIN = "https://haiyo.example";
const { app, db } = useApp({ config: { appOrigin: ORIGIN } });
const NOT_FOUND = { error: "not_found" };

const putAvatar = async (who: Actor, url: string, body: Buffer) =>
  expect((await app.inject({ method: "PUT", url, headers: { cookie: who.cookie, "content-type": "image/png" }, payload: body })).statusCode).toBe(200);
const keyOf = async (id: string) => (await db.query<{ avatar_key: string | null }>("select avatar_key from principals where id = $1", [id])).rows[0]!.avatar_key!;
const groupKeyOf = async (id: string) => (await db.query<{ avatar_key: string | null }>("select avatar_key from conversations where id = $1", [id])).rows[0]!.avatar_key!;
const pathOf = (kind: "p" | "g", id: string, key: string) => avatarLink(ORIGIN, app.deps.config.authSecret, kind, id, key, Date.now()).slice(ORIGIN.length);
const get = (path: string) => app.inject({ method: "GET", url: path });

/** What the link at `path` serves: 200 with the link's headers, a JPEG, square, at most 512 and well under 1 MB; its bytes and side. */
async function served(path: string): Promise<{ bytes: Buffer; side: number }> {
  const r = await get(path);
  expect(r.statusCode).toBe(200);
  expect(r.headers["content-type"]).toBe("image/jpeg");
  expect(r.headers["x-content-type-options"]).toBe("nosniff");
  expect(r.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
  expect(String(r.headers["cache-control"])).toMatch(/^private, max-age=\d+$/);
  expect(r.headers["set-cookie"]).toBeUndefined();
  const meta = await sharp(r.rawPayload).metadata();
  expect(meta.format).toBe("jpeg");
  expect(meta.width).toBe(meta.height);
  expect(meta.width!).toBeLessThanOrEqual(512);
  expect(r.rawPayload.length).toBeLessThan(PUSH_AVATAR_MAX_BYTES / 4);
  return { bytes: r.rawPayload, side: meta.width! };
}
const expectGone = async (path: string) => {
  const r = await get(path);
  expect([r.statusCode, JSON.parse(r.body)]).toEqual([404, NOT_FOUND]);
};
const webp = (w: number, h: number, colour = "#20a040") => sharp({ create: { width: w, height: h, channels: 3, background: colour } }).webp().toBuffer();
/** A noisy PNG (it does not compress: a large file). */
const noisyPng = (w: number, h: number) => sharp(randomBytes(w * h * 3), { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();

describe("reencode.ts: the square cover crop", () => {
  test("a wide picture cropped to its centre square, at most the long side asked for, never enlarged", async () => {
    // Left third red, middle blue, right third red: the centre square is blue.
    const wide = await sharp({ create: { width: 900, height: 300, channels: 3, background: "#ff0000" } })
      .composite([{ input: await plainPng(300, 300, "#0000ff"), left: 300, top: 0 }])
      .png()
      .toBuffer();
    const out = await reencodeImage(wide, { longSide: 512, format: "jpeg", square: true });
    expect([out.mime, out.width, out.height]).toEqual(["image/jpeg", 300, 300]);
    const [r, , b] = await meanColour(out.data);
    expect(b!).toBeGreaterThan(200);
    expect(r!).toBeLessThan(40);
    const big = await reencodeImage(await plainPng(1200, 2000), { longSide: 512, format: "jpeg", square: true });
    expect([big.width, big.height]).toEqual([512, 512]);
    // Without `square`, the old behaviour: the long side brought down, the shape kept.
    const kept = await reencodeImage(wide, { longSide: 512, format: "jpeg" });
    expect([kept.width, kept.height]).toEqual([512, 171]);
  });
});

describe("the link converts any stored custom picture", () => {
  test("a WebP avatar (what the web's crop saves): a 512 square JPEG", async () => {
    const a = await signUp(app, "nc_webp");
    await putAvatar(a, "/api/me/avatar", await webp(512, 512));
    const { bytes, side } = await served(pathOf("p", a.id, await keyOf(a.id)));
    expect(side).toBe(512);
    const [r, g] = await meanColour(bytes);
    expect(g!).toBeGreaterThan(r!);
  });

  test("a large PNG (a file over 1 MB; 2000² pixels): brought down to 512", async () => {
    const a = await signUp(app, "nc_large");
    const big = await noisyPng(700, 700);
    expect(big.length).toBeGreaterThan(PUSH_AVATAR_MAX_BYTES);
    await putAvatar(a, "/api/me/avatar", big);
    expect((await served(pathOf("p", a.id, await keyOf(a.id)))).side).toBe(512);
    await putAvatar(a, "/api/me/avatar", await plainPng(2000, 2000));
    expect((await served(pathOf("p", a.id, await keyOf(a.id)))).side).toBe(512);
  });

  test("a picture that is not square: its centre square; a small one is not enlarged; a PNG of one pixel is a JPEG of one", async () => {
    const a = await signUp(app, "nc_shape");
    await putAvatar(a, "/api/me/avatar", await plainPng(300, 200));
    expect((await served(pathOf("p", a.id, await keyOf(a.id)))).side).toBe(200);
    await putAvatar(a, "/api/me/avatar", await webp(640, 1000));
    expect((await served(pathOf("p", a.id, await keyOf(a.id)))).side).toBe(512);
    await putAvatar(a, "/api/me/avatar", await plainPng(1, 1));
    expect((await served(pathOf("p", a.id, await keyOf(a.id)))).side).toBe(1);
  });

  test("an animated picture: its first frame", async () => {
    const a = await signUp(app, "nc_animated");
    const frame = (colour: string) => plainPng(64, 64, colour);
    const animated = await sharp([await frame("#ff0000"), await frame("#0000ff")], { join: { animated: true } }).webp().toBuffer();
    expect((await sharp(animated).metadata()).pages).toBe(2);
    await putAvatar(a, "/api/me/avatar", animated);
    const { bytes, side } = await served(pathOf("p", a.id, await keyOf(a.id)));
    expect(side).toBe(64);
    const [r, , b] = await meanColour(bytes);
    expect(r!).toBeGreaterThan(200);
    expect(b!).toBeLessThan(40);
  });

  test("EXIF with GPS in: none out (no EXIF at all), the picture upright", async () => {
    const a = await signUp(app, "nc_gps");
    const input = await jpegWithGps(40, 20);
    expect(input.includes(GPS_MARK)).toBe(true);
    await putAvatar(a, "/api/me/avatar", input);
    const { bytes, side } = await served(pathOf("p", a.id, await keyOf(a.id)));
    expect(side).toBe(20);
    expect(bytes.includes(GPS_MARK)).toBe(false);
    const meta = await sharp(bytes).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(meta.orientation ?? 1).toBe(1);
  });

  test("an Agent's and a group's picture are converted too", async () => {
    const owner = await signUp(app, "nc_kinds_o");
    const agent = (await mustCreateAgent(app, owner, { handle: "nckindsbot", name: "Bot" })) as { id: string };
    await putAvatar(owner, `/api/agents/${agent.id}/avatar`, await webp(300, 300));
    expect((await served(pathOf("p", agent.id, await keyOf(agent.id)))).side).toBe(300);
    const g = await group(app, owner, "nc_g", [await signUp(app, "nc_kinds_b"), await signUp(app, "nc_kinds_c")]);
    await putAvatar(owner, `/api/conversations/${g}/avatar`, await plainPng(800, 600));
    expect((await served(pathOf("g", g, await groupKeyOf(g)))).side).toBe(512);
  });
});

describe("a picture that cannot be decoded: the link's 404", () => {
  test("a corrupt file (a PNG cut in half), and one over the pixel limit", async () => {
    const a = await signUp(app, "nc_corrupt");
    const whole = await noisyPng(256, 256);
    await putAvatar(a, "/api/me/avatar", whole.subarray(0, whole.length >> 1));
    await expectGone(pathOf("p", a.id, await keyOf(a.id)));
    await putAvatar(a, "/api/me/avatar", pngClaiming(10_000, 5_000));
    await expectGone(pathOf("p", a.id, await keyOf(a.id)));
    // HEAD agrees.
    expect((await app.inject({ method: "HEAD", url: pathOf("p", a.id, await keyOf(a.id)) })).statusCode).toBe(404);
  });
});

describe("the cache", () => {
  test("one encode for a burst of requests (at once and after), the same bytes each time", async () => {
    const a = await signUp(app, "nc_cache");
    await putAvatar(a, "/api/me/avatar", await webp(700, 700));
    const path = pathOf("p", a.id, await keyOf(a.id));
    const pictures = pushPictures(app.deps.blobs);
    const before = pictures.encodes;
    const burst = await Promise.all(Array.from({ length: 12 }, () => get(path)));
    for (const r of burst) expect(r.statusCode).toBe(200);
    const later = await get(path);
    expect(pictures.encodes - before).toBe(1);
    for (const r of [...burst, later]) expect(r.rawPayload.equals(burst[0]!.rawPayload)).toBe(true);
    // A corrupt one is decided once too.
    const whole = await noisyPng(128, 128);
    await putAvatar(a, "/api/me/avatar", whole.subarray(0, whole.length >> 1));
    const bad = pathOf("p", a.id, await keyOf(a.id));
    const mid = pictures.encodes;
    for (let i = 0; i < 5; i++) await expectGone(bad);
    expect(pictures.encodes - mid).toBe(1);
  });

  test("a new picture is a new key: the old link stops (its signature no longer matches) and the new one serves the new picture", async () => {
    const a = await signUp(app, "nc_change");
    await putAvatar(a, "/api/me/avatar", await webp(128, 128, "#ff0000"));
    const old = pathOf("p", a.id, await keyOf(a.id));
    const first = await served(old);
    await putAvatar(a, "/api/me/avatar", await webp(128, 128, "#0000ff"));
    await expectGone(old);
    const fresh = await served(pathOf("p", a.id, await keyOf(a.id)));
    expect(fresh.bytes.equals(first.bytes)).toBe(false);
    const [r, , b] = await meanColour(fresh.bytes);
    expect(b!).toBeGreaterThan(r!);
    await db.query("update principals set avatar_key = null, avatar_version = avatar_version + 1 where id = $1", [a.id]);
    await expectGone(pathOf("p", a.id, "anything"));
  });
});
