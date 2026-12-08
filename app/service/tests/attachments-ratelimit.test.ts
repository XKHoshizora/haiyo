import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { fsBlobStore } from "../src/attachments/blob.ts";
import { MAX_CONCURRENT_UPLOADS } from "../src/attachments/slots.ts";
import { befriend, cookieHeaderFrom, signIn, signUp, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { CLOSING, MULTIPART, destroyOpenRequests, multipart, openRequest, partHead, type OpenRequest } from "./helpers/multipart.ts";
import { closeAllSockets } from "./helpers/ws.ts";

const blobDir = mkdtempSync(path.join(tmpdir(), "af-att-rl-"));
afterAll(() => rmSync(blobDir, { recursive: true, force: true }));

// Scale 1: the limits as shipped — 200 uploads an hour per principal (design 2026-12-01 §9), 3 at once. The per-file cap at its
// smallest (1 MiB), so that a refusal for size is cheap to send.
const MAX_BYTES = 1024 ** 2;
const { app } = useApp({ blobs: fsBlobStore(blobDir), env: { RATE_LIMIT_SCALE: "1", ATTACHMENT_MAX_BYTES: String(MAX_BYTES) } });
afterEach(async () => {
  destroyOpenRequests();
  await closeAllSockets();
});

const BUSY = { status: 429, json: { error: "rate_limited", reason: "busy" } };
const HOURLY = { status: 429, json: { error: "rate_limited" } };

const upload = async (who: { cookie: string }, conv: string) => {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename: "a.txt", type: "text/plain", data: "hello" }]),
  });
  return { status: res.statusCode, json: JSON.parse(res.body) };
};

/** An upload whose body is still arriving: it holds one of its principal's slots until `finish`. */
async function started(who: { cookie: string }, conv: string): Promise<OpenRequest> {
  const open = await openRequest(app, { path: `/api/conversations/${conv}/attachments`, cookie: who.cookie });
  await open.write(partHead({ name: "file", filename: "slow.txt", type: "text/plain" }));
  await open.write("slow");
  return open;
}
const finish = async (open: OpenRequest) => {
  await open.write(CLOSING);
  await open.end();
  const res = await open.response;
  return { status: res.status, json: JSON.parse(res.body) };
};

/** A second session of the same person (another tab or device). */
const secondSession = async (who: Actor): Promise<{ cookie: string }> => ({ cookie: cookieHeaderFrom((await signIn(app, who.email, who.password)).headers["set-cookie"]) });

/** Waits until `n` of `who`'s uploads hold a slot (the slot is taken before the body is read). */
const holding = async (who: Actor, n: number) => {
  for (let i = 0; i < 400 && app.deps.uploads.inProgress(who.id) < n; i++) await new Promise((r) => setTimeout(r, 10));
  expect(app.deps.uploads.inProgress(who.id)).toBe(n);
};

describe("upload rate limit", () => {
  it("allows 200 uploads per hour per principal, then 429 rate_limited; the other party is unaffected", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const { conversationId: dm } = await befriend(app, a, b);
    for (let i = 1; i <= 200; i++) expect((await upload(a, dm)).status, `upload ${i}`).toBe(201);
    expect(await upload(a, dm)).toEqual(HOURLY);
    expect((await upload(b, dm)).status).toBe(201);
  }, 60_000);

  it("an upload refused after it took its slot is counted (§9): 199 accepted and one over the per-file cap (413 too_large), then the next is 429 rate_limited", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const { conversationId: dm } = await befriend(app, a, b);
    for (let i = 1; i <= 199; i++) expect((await upload(a, dm)).status, `upload ${i}`).toBe(201);
    const big = await app.inject({
      method: "POST",
      url: `/api/conversations/${dm}/attachments`,
      headers: { cookie: a.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename: "big.bin", type: "application/octet-stream", data: Buffer.alloc(MAX_BYTES + 1, 120) }]),
    });
    expect([big.statusCode, JSON.parse(big.body)]).toEqual([413, { error: "too_large" }]);
    expect(await upload(a, dm)).toEqual(HOURLY);
    expect((await upload(b, dm)).status).toBe(201);
  }, 60_000);

  it(`a ${MAX_CONCURRENT_UPLOADS + 1}th upload at once is 429 with reason busy and is not counted: five busy refusals, then 200 uploads are all accepted`, async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const { conversationId: dm } = await befriend(app, a, b);
    const open: OpenRequest[] = [];
    for (let i = 0; i < MAX_CONCURRENT_UPLOADS; i++) open.push(await started(a, dm));
    await holding(a, MAX_CONCURRENT_UPLOADS);
    for (let i = 0; i < 5; i++) expect(await upload(a, dm)).toEqual(BUSY);
    for (const o of open) expect((await finish(o)).status).toBe(201);
    for (let i = MAX_CONCURRENT_UPLOADS + 1; i <= 200; i++) expect((await upload(a, dm)).status, `upload ${i}`).toBe(201);
    expect(await upload(a, dm)).toEqual(HOURLY);
  }, 60_000);

  it("two sessions of one person uploading six at once: the three slots are shared — three busy, retried, all done", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const { conversationId: dm } = await befriend(app, a, b);
    const tab2 = await secondSession(a);
    const open = [await started(a, dm), await started(tab2, dm), await started(a, dm)];
    await holding(a, MAX_CONCURRENT_UPLOADS);
    const refused = [await upload(tab2, dm), await upload(a, dm), await upload(tab2, dm)];
    expect(refused).toEqual([BUSY, BUSY, BUSY]);
    for (const o of open) expect((await finish(o)).status).toBe(201);
    for (const who of [tab2, a, tab2]) expect((await upload(who, dm)).status).toBe(201);
  });
});
