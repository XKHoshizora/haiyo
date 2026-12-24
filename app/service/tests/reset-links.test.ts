import { expect, test } from "vitest";
import { keptResetLink, RESET_LINKS } from "../src/auth/reset-links.ts";
import { api, mailLink, signIn, signUp } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * A password-reset link is kept as a hash (src/auth/reset-links.ts): what stands in `verification` is no link and makes none. The
 * operators' table is held to the same in tests/admin-operators.test.ts.
 */
const { app, db } = useApp({ agentWorker: false });
const NEW = "an entirely new password";

async function askedFor(handle: string) {
  const person = await signUp(app, handle);
  await api(app, null, "POST", "/api/auth/request-password-reset", { email: person.email });
  const link = await mailLink(app, person.email, "reset_password");
  return { person, token: new URLSearchParams(link.split("?")[1]).get("token")! };
}
const reset = (token: string, newPassword = NEW) => api(app, null, "POST", "/api/auth/reset-password", { newPassword, token });
/** The reset links that stand there; the table notes other things too (the browser somebody registered in: src/auth/signup-browser.ts). */
const kept = async () => (await db.query<{ identifier: string }>(`select identifier from verification where ${RESET_LINKS} order by "createdAt"`)).rows.map((r) => r.identifier);

test("the table keeps the hash of a reset link, and the link in the mail works", async () => {
  const { person, token } = await askedFor("kept_hashed");
  expect(await kept()).toEqual([keptResetLink(token)]);
  expect((await kept()).join()).not.toContain(token);
  expect((await reset(token)).status).toBe(200);
  expect((await signIn(app, person.email, NEW)).statusCode).toBe(200);
  expect(await kept()).toEqual([]);
});

test("nothing that stands in the table is accepted as a link, whole or in part", async () => {
  const { person, token } = await askedFor("read_table");
  const [identifier] = await kept();
  const hash = identifier!.slice(identifier!.indexOf(":") + 1);
  // Better Auth looks for an identifier as it was given when its hash finds nothing: no token may spell the kept form.
  for (const tried of [identifier!, hash, `:${hash}`, identifier!.slice(1)]) {
    expect(await reset(tried)).toEqual({ status: 400, json: { error: "invalid_token" } });
  }
  expect((await signIn(app, person.email, person.password)).statusCode).toBe(200);
  expect((await reset(token)).status).toBe(200);
});

test("a link asked for before links were hashed still works once, and ends the account's others of both forms", async () => {
  const { person, token } = await askedFor("asked_before");
  await db.query(`update verification set identifier = $1 where ${RESET_LINKS}`, [`reset-password:${token}`]);
  await api(app, null, "POST", "/api/auth/request-password-reset", { email: person.email });
  expect(await kept()).toHaveLength(2);
  expect((await reset(token)).status).toBe(200);
  expect(await kept()).toEqual([]);
  expect((await reset(token, "one more new password")).status).toBe(400);
});
