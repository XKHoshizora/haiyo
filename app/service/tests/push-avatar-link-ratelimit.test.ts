import { expect, test } from "vitest";
import { AVATAR_LINK_PATH, avatarLink } from "../src/push/avatar-link.ts";
import { signUp } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";

/** A picture that decodes (the link converts what it serves, NOTIF-AV2). */
const PNG = await plainPng(8, 8);

/**
 * NOTIF-AV: the signed avatar link is throttled per client address as the other GETs anyone may make without a session are (an e-mail
 * verification link: 60 a minute, times `RATE_LIMIT_SCALE`) — a link that does not serve counts too, so it is no way to try links.
 */

const ORIGIN = "https://haiyo.example";
const { app, db } = useApp({ env: { RATE_LIMIT_SCALE: "0.1" }, config: { appOrigin: ORIGIN } });

test("60 a minute per address (scaled: 6 here), refused ones and good ones alike; then 429", async () => {
  const a = await signUp(app, "nl_rate");
  expect((await app.inject({ method: "PUT", url: "/api/me/avatar", headers: { cookie: a.cookie, "content-type": "image/png" }, payload: PNG })).statusCode).toBe(200);
  const key = (await db.query<{ avatar_key: string }>("select avatar_key from principals where id = $1", [a.id])).rows[0]!.avatar_key;
  const good = avatarLink(ORIGIN, app.deps.config.authSecret, "p", a.id, key, Date.now()).slice(ORIGIN.length);
  const bad = `${AVATAR_LINK_PATH}/p/${a.id}/1999999999/${"A".repeat(43)}`;
  const codes: number[] = [];
  for (let i = 0; i < 6; i++) codes.push((await app.inject({ method: "GET", url: i % 2 === 0 ? good : bad })).statusCode);
  expect(codes).toEqual([200, 404, 200, 404, 200, 404]);
  const over = await app.inject({ method: "GET", url: good });
  expect(over.statusCode).toBe(429);
  expect(JSON.parse(over.body)).toEqual({ error: "rate_limited" });
});
