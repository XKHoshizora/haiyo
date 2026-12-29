import { randomUUID } from "node:crypto";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { lookFilesOf, storeLookFiles, swapLook } from "../src/agents/look-store.ts";
import { sweepPendingBlobs } from "../src/attachments/pending.ts";
import type { Db, Tx } from "../src/db.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, PNG, SITE_ENV } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { GPS_MARK, jpegWithGps, meanColour, plainPng, pngClaiming, twoFrameGif } from "./helpers/images.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets, connect, type Push } from "./helpers/ws.ts";

/**
 * The Agent's look, task L1 (design docs/design/2026-12-07-agent-look.md §4–§6): storage and serving. The owner's raw upload becomes
 * two clean still images (attachments/reencode.ts) — `full` and `card` —; it is served at `GET/HEAD /api/agents/:id/look/{card|full}
 * ?rev=N` under the one look-visibility rule (`lookSeenSql`), current revision only, `private, no-store`; profiles, cards, sync and
 * pushes carry `lookRevision` per recipient; replacement, removal and the Agent's deletion hold the old files in `pending_blobs` in the
 * transaction that drops them.
 */
const { blobs, probe } = useProbeBlobs("af-look-");
const lines: string[] = [];
const { app, db } = useApp({ blobs, env: SITE_ENV, config: SOCIAL_ON, logStream: { write: (line) => void lines.push(line) } });

afterEach(closeAllSockets);

const DESCRIPTION_SECRET = "银色短发，左眼下有一颗泪痣，穿深蓝色风衣";

async function put(who: Actor, agentId: string, body: Buffer, type = "image/jpeg") {
  const res = await app.inject({ method: "PUT", url: `/api/agents/${agentId}/look`, headers: { cookie: who.cookie, "content-type": type }, payload: body });
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
}

async function fetchLook(who: Actor | null, agentId: string, size: string, rev: number | string | null, method: "GET" | "HEAD" = "GET") {
  const res = await app.inject({
    method,
    url: `/api/agents/${agentId}/look/${size}${rev === null ? "" : `?rev=${rev}`}`,
    headers: who ? { cookie: who.cookie } : {},
  });
  return { status: res.statusCode, headers: res.headers, body: res.rawPayload };
}

async function stored(key: string): Promise<Buffer | null> {
  try {
    const chunks: Buffer[] = [];
    for await (const c of (await blobs.get(key)) as AsyncIterable<Buffer>) chunks.push(c);
    return Buffer.concat(chunks);
  } catch {
    return null;
  }
}

const row = async (agentId: string) =>
  (await db.query<{ revision: number; state: string; full_key: string | null; card_key: string | null; description: string; description_source: string | null; job: string; held: boolean }>(
    "select revision, state, full_key, card_key, description, description_source, job, held from agent_looks where agent_id = $1",
    [agentId],
  )).rows[0] ?? null;

const pending = async (keys: string[]) => (await db.query<{ key: string }>("select key from pending_blobs where key = any($1::text[]) order by key", [keys])).rows.map((r) => r.key);

/** Owner, an Agent with a look (from a sideways JPEG carrying GPS), and its row. */
async function withLook(name: string, over: Record<string, unknown> = {}) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, over);
  const res = await put(owner, agent.id, await jpegWithGps(1200, 900));
  expect(res.status).toBe(200);
  return { owner, agent, look: (await row(agent.id))! };
}

async function seat(conv: string, principalId: string): Promise<void> {
  await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) select id, $2, 'speaker', seq from conversations where id = $1", [conv, principalId]);
}

describe("PUT /api/agents/:id/look: one clean still image, in two sizes", () => {
  it("the owner's upload is decoded and re-encoded: no EXIF and no GPS in either stored file, turned upright, full ≤ 1536 and card ≤ 768, both WebP, card ≠ full; the owner's view says revision 1, shown", async () => {
    const owner = await signUp(app, "lk_put");
    const agent = await mustCreateAgent(app, owner);
    expect(agent.look).toBeNull();
    const input = await jpegWithGps(2400, 1800);
    expect(input.includes(GPS_MARK)).toBe(true);
    const res = await put(owner, agent.id, input);
    // `job`: SITE_ENV has no free-tier site model that sees images, so the description writer (task L2) has none to call: `no_model`.
    expect(res).toEqual({ status: 200, json: { look: { revision: 1, state: "shown", description: "", source: null, job: "no_model", held: false, writer: false } } });
    const r = (await row(agent.id))!;
    expect(r.full_key).toMatch(/^look-/);
    expect(r.card_key).toMatch(/^look-/);
    const full = (await stored(r.full_key!))!;
    const card = (await stored(r.card_key!))!;
    for (const bytes of [full, card]) {
      expect(bytes.includes(GPS_MARK)).toBe(false);
      expect(bytes.includes(Buffer.from("Exif", "latin1"))).toBe(false);
      const meta = await sharp(bytes).metadata();
      expect([meta.format, meta.exif, meta.orientation]).toEqual(["webp", undefined, undefined]);
    }
    // 2400 × 1800 stored sideways (orientation 6) is 1800 × 2400 upright.
    expect([(await sharp(full).metadata()).width, (await sharp(full).metadata()).height]).toEqual([1152, 1536]);
    expect([(await sharp(card).metadata()).width, (await sharp(card).metadata()).height]).toEqual([576, 768]);
    expect(full.equals(card)).toBe(false);
    // Neither new key is left held; nothing else was written.
    expect(await pending([r.full_key!, r.card_key!])).toEqual([]);
    expect(probe.puts.map((p) => p.key).sort()).toEqual([r.full_key!, r.card_key!].sort());
    // The owner's view.
    expect((await api(app, owner, "GET", `/api/agents/${agent.id}`)).json.look).toEqual({ revision: 1, state: "shown", description: "", source: null, job: "no_model", held: false, writer: false });
    expect((await api(app, owner, "GET", "/api/agents")).json.agents[0].look).toMatchObject({ revision: 1 });
  });

  it("an animated GIF is stored as its first frame alone", async () => {
    const owner = await signUp(app, "lk_gif");
    const agent = await mustCreateAgent(app, owner);
    expect((await put(owner, agent.id, await twoFrameGif(), "image/gif")).status).toBe(200);
    const r = (await row(agent.id))!;
    for (const key of [r.full_key!, r.card_key!]) {
      const bytes = (await stored(key))!;
      const meta = await sharp(bytes, { animated: true }).metadata();
      expect([meta.pages ?? 1, meta.width, meta.height]).toEqual([1, 30, 10]);
      const [red, , blue] = await meanColour(bytes);
      expect(red).toBeGreaterThan(200);
      expect(blue).toBeLessThan(50);
    }
  });

  it("refusals: over 40 MP (100 MP claimed) → 400 image_too_large; not an image, or SVG → 400 invalid_request; over 8 MB → 413; nothing is stored and nothing is left held", async () => {
    const owner = await signUp(app, "lk_refuse");
    const agent = await mustCreateAgent(app, owner);
    expect(await put(owner, agent.id, pngClaiming(10_000, 10_000), "image/png")).toEqual({ status: 400, json: { error: "image_too_large" } });
    expect(await put(owner, agent.id, Buffer.from("not an image at all"), "image/png")).toEqual({ status: 400, json: { error: "invalid_request" } });
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
    expect((await put(owner, agent.id, svg, "image/png")).status).toBe(400);
    const big = Buffer.concat([await plainPng(10, 10), Buffer.alloc(8 * 1024 * 1024)]);
    expect((await put(owner, agent.id, big, "image/png")).status).toBe(413);
    expect(await row(agent.id)).toBeNull();
    expect(probe.puts).toEqual([]);
    expect((await db.query("select count(*)::int as n from pending_blobs where key like 'look-%'")).rows[0]).toEqual({ n: 0 });
    // Up to 8 MB is taken (a PNG of noise of about 3 MB).
    const noise = await sharp(Buffer.from(Array.from({ length: 1000 * 1000 * 3 }, (_, i) => (i * 2654435761) % 251)), { raw: { width: 1000, height: 1000, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
    expect(noise.length).toBeGreaterThan(2 * 1024 * 1024);
    expect((await put(owner, agent.id, noise, "image/png")).status).toBe(200);
  });

  // Review LOOK-7 (L1): the declared type is ignored, so a parameter on it (`; charset=…`) is no reason to refuse the upload.
  it("a Content-Type with a parameter is taken as its type: image/png; charset=utf-8 and application/octet-stream; x=1 upload; text/plain is still 415", async () => {
    const owner = await signUp(app, "lk_ctparam");
    const agent = await mustCreateAgent(app, owner);
    expect((await put(owner, agent.id, await plainPng(20, 30), "image/png; charset=utf-8")).status).toBe(200);
    expect((await put(owner, agent.id, await plainPng(20, 30), "application/octet-stream; x=1")).json.look.revision).toBe(2);
    expect((await put(owner, agent.id, await plainPng(20, 30), "text/plain; charset=utf-8")).status).toBe(415);
  });

  // Review LOOK-H3 (L1): an animated PNG is a PNG whose first frame is taken, as a GIF's is — wherever its animation chunk lies (the
  // type read from the first 4 100 bytes says `image/apng` only when that chunk lies within them).
  it("an animated PNG is taken as a PNG, its animation chunk near the start or far from it: stored as one still", async () => {
    const owner = await signUp(app, "lk_apng");
    const agent = await mustCreateAgent(app, owner);
    const chunk = (type: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
      const out = Buffer.alloc(8 + data.length + 4);
      out.writeUInt32BE(data.length, 0);
      body.copy(out, 4);
      out.writeUInt32BE(crc32(body), 8 + data.length);
      return out;
    };
    const acTL = chunk("acTL", Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]));
    const apng = async (pad: number) => {
      const png = await plainPng(24, 36);
      // Signature (8) and IHDR (25), then an optional text chunk of `pad` bytes, then acTL, then the rest (IDAT…IEND).
      const text = pad > 0 ? [chunk("tEXt", Buffer.concat([Buffer.from("Comment\0", "latin1"), Buffer.alloc(pad, 0x61)]))] : [];
      return Buffer.concat([png.subarray(0, 33), ...text, acTL, png.subarray(33)]);
    };
    for (const pad of [0, 6000]) {
      const res = await put(owner, agent.id, await apng(pad), "image/png");
      expect([pad, res.status]).toEqual([pad, 200]);
      const meta = await sharp((await stored((await row(agent.id))!.full_key!))!).metadata();
      expect([meta.format, meta.pages ?? 1, meta.width, meta.height]).toEqual(["webp", 1, 24, 36]);
    }
  });

  it("anyone but the owner, and an id that is no Agent, get the same 404; a deleted Agent is 409; signed out is 401", async () => {
    const owner = await signUp(app, "lk_own");
    const stranger = await signUp(app, "lk_str");
    const agent = await mustCreateAgent(app, owner);
    const real = await put(stranger, agent.id, PNG, "image/png");
    expect(real).toEqual(await put(stranger, randomUUID(), PNG, "image/png"));
    expect(real.status).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/api/agents/${agent.id}/look?rev=1`, headers: { cookie: stranger.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: "PUT", url: `/api/agents/${agent.id}/look`, headers: { "content-type": "image/png" }, payload: PNG })).statusCode).toBe(401);
    expect(await row(agent.id)).toBeNull();
    expect((await api(app, owner, "DELETE", `/api/agents/${agent.id}`)).status).toBe(200);
    expect(await put(owner, agent.id, PNG, "image/png")).toEqual({ status: 409, json: { error: "agent_deleted" } });
  });
});

describe("GET/HEAD /api/agents/:id/look/{card|full}?rev=N", () => {
  it("serves the current revision's file of that size: private, no-store, nosniff, sandboxed, image/webp; a card request never gets the full file; HEAD answers the same without a body", async () => {
    const { owner, agent, look } = await withLook("lk_get");
    const card = await fetchLook(owner, agent.id, "card", 1);
    const full = await fetchLook(owner, agent.id, "full", 1);
    expect([card.status, full.status]).toEqual([200, 200]);
    expect(card.body.equals((await stored(look.card_key!))!)).toBe(true);
    expect(full.body.equals((await stored(look.full_key!))!)).toBe(true);
    expect(card.body.equals(full.body)).toBe(false);
    for (const r of [card, full]) {
      expect(r.headers["content-type"]).toBe("image/webp");
      expect(r.headers["cache-control"]).toBe("private, no-store");
      expect(r.headers["x-content-type-options"]).toBe("nosniff");
      expect(r.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
    }
    const head = await fetchLook(owner, agent.id, "card", 1, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers["cache-control"]).toBe("private, no-store");
    expect(head.headers["content-type"]).toBe("image/webp");
    expect(head.body.length).toBe(0);
  });

  it("404 for a stale or future revision, a revision that is no number, none at all, a size that is neither, and an Agent without a look; 401 signed out", async () => {
    const { owner, agent } = await withLook("lk_stale");
    expect((await put(owner, agent.id, await plainPng(50, 80), "image/png")).json.look.revision).toBe(2);
    const none = await mustCreateAgent(app, owner);
    for (const [size, rev] of [["card", 1], ["full", 1], ["card", 3], ["card", "abc"], ["card", "2.0"], ["card", null], ["thumb", 2], ["full", 0], ["card", -2]] as const) {
      expect([size, rev, (await fetchLook(owner, agent.id, size, rev)).status]).toEqual([size, rev, 404]);
      expect([size, rev, (await fetchLook(owner, agent.id, size, rev, "HEAD")).status]).toEqual([size, rev, 404]);
    }
    expect((await fetchLook(owner, agent.id, "card", 2)).status).toBe(200);
    expect((await fetchLook(owner, none.id, "card", 1)).status).toBe(404);
    expect((await fetchLook(null, agent.id, "card", 2)).status).toBe(401);
  });
});

describe("one look-visibility rule (lookSeenSql) for every size, the profile data and the pushes", () => {
  /**
   * owner's Agent (it takes no contacts: discoverable to nobody) in a group with co; dis is a stranger an Agent that takes contacts is
   * discoverable to; str a stranger.
   */
  async function world(name: string) {
    const { owner, agent } = await withLook(name);
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [agent.id]);
    const [co, str, other] = [await signUp(app, `${name}_co`), await signUp(app, `${name}_str`), await signUp(app, `${name}_x`)];
    const g = await group(app, owner, "team", [co, other]);
    await seat(g, agent.id);
    return { owner, agent, co, str, g };
  }
  const status = async (who: Actor, agentId: string, rev = 1) => {
    const card = (await fetchLook(who, agentId, "card", rev)).status;
    const full = (await fetchLook(who, agentId, "full", rev)).status;
    const head = (await fetchLook(who, agentId, "card", rev, "HEAD")).status;
    expect(new Set([card, full, head]).size).toBe(1);
    return card;
  };
  const block = (blocker: string, blocked: string) => db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [blocker, blocked]);
  const unblock = (blocker: string, blocked: string) => db.query("delete from blocks where blocker_id = $1 and blocked_id = $2", [blocker, blocked]);
  const syncedRevision = async (who: Actor, agentId: string) => {
    const p = (await api(app, who, "GET", "/api/sync")).json.principals.find((x: { id: string }) => x.id === agentId);
    return p ? (p.lookRevision ?? 0) : "unlisted";
  };

  it("the owner, a co-member and someone it is discoverable to see it; a stranger it is not discoverable to does not — and sync, the members list and the card say the same revision (absent = 0)", async () => {
    const { owner, agent, co, str, g } = await world("lk_vis");
    expect(await status(owner, agent.id)).toBe(200);
    expect(await status(co, agent.id)).toBe(200);
    expect(await status(str, agent.id)).toBe(404);
    expect(await syncedRevision(owner, agent.id)).toBe(1);
    expect(await syncedRevision(co, agent.id)).toBe(1);
    const members = (await api(app, co, "GET", `/api/conversations/${g}/members`)).json.members;
    expect(members.find((m: { id: string }) => m.id === agent.id).lookRevision).toBe(1);
    expect(members.find((m: { id: string }) => m.id === co.id).lookRevision).toBeUndefined();
    // Discoverable to str once it takes contacts again: the card says so and the file is served.
    await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [agent.id]);
    expect(await status(str, agent.id)).toBe(200);
    expect((await api(app, str, "GET", `/api/principals/agent-card/${agent.id}`)).json).toMatchObject({ id: agent.id, lookRevision: 1 });
    // A message read names the Agent with its revision too.
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [agent.id]);
    expect(await status(str, agent.id)).toBe(404);
    // An Agent without a look carries no lookRevision at all (byte-identical to before).
    const bare = await mustCreateAgent(app, owner);
    await seat(g, bare.id);
    const bareMember = (await api(app, co, "GET", `/api/conversations/${g}/members`)).json.members.find((m: { id: string }) => m.id === bare.id);
    expect(Object.keys(bareMember)).not.toContain("lookRevision");
  });

  it("a block either way between the viewer and the Agent, or the viewer and its owner, hides it from a co-member and from someone it is discoverable to", async () => {
    const { owner, agent, co, str } = await world("lk_blk");
    await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [agent.id]);
    for (const viewer of [co, str]) {
      for (const [blocker, blocked] of [
        [viewer.id, agent.id],
        [agent.id, viewer.id],
        [viewer.id, owner.id],
        [owner.id, viewer.id],
      ] as const) {
        await block(blocker, blocked);
        expect([viewer.handle, blocker === viewer.id ? "viewer" : "other", await status(viewer, agent.id), await syncedRevision(viewer, agent.id)]).toEqual([
          viewer.handle,
          blocker === viewer.id ? "viewer" : "other",
          404,
          viewer === co ? 0 : "unlisted",
        ]);
        await unblock(blocker, blocked);
      }
      expect(await status(viewer, agent.id)).toBe(200);
    }
    // The owner sees it whatever they block.
    await block(owner.id, co.id);
    expect(await status(owner, agent.id)).toBe(200);
  });

  it("a disabled or deleted Agent's look is nobody's but its owner's (disabled) and nobody's at all once deleted; a private look is its owner's alone", async () => {
    const { owner, agent, co } = await world("lk_gone");
    await db.query("update agents set disabled_at = now() where principal_id = $1", [agent.id]);
    expect([await status(owner, agent.id), await status(co, agent.id), await syncedRevision(co, agent.id)]).toEqual([200, 404, 0]);
    await db.query("update agents set disabled_at = null where principal_id = $1", [agent.id]);
    await db.query("update agent_looks set state = 'private' where agent_id = $1", [agent.id]);
    expect([await status(owner, agent.id), await status(co, agent.id), await syncedRevision(co, agent.id), await syncedRevision(owner, agent.id)]).toEqual([200, 404, 0, 1]);
    await db.query("update agent_looks set state = 'shown' where agent_id = $1", [agent.id]);
    // Deleted (straight in the table: the rule alone, before the route's purge).
    await db.query("update agents set deleted_at = now() where principal_id = $1", [agent.id]);
    expect(await status(co, agent.id)).toBe(404);
  });

  // Review LOOK-3 of L1 (2026-12-07): the rule is asked again once the file is read, before anything is sent — a block, a replacement or a
  // removal that lands while the file is being read leaves the viewer with nothing.
  it("a block, a replacement or a removal that lands while the file is being read: 404, nothing of the picture sent", async () => {
    const { owner, agent, co } = await world("lk_mid");
    const during = async (change: () => Promise<unknown>, rev: number) => {
      probe.beforeGet = async () => {
        probe.beforeGet = undefined;
        await change();
      };
      const res = await fetchLook(co, agent.id, "full", rev);
      return [res.status, res.body.length > 0 && res.status === 200];
    };
    expect(await during(() => block(owner.id, co.id), 1)).toEqual([404, false]);
    await unblock(owner.id, co.id);
    expect(await status(co, agent.id)).toBe(200);
    expect(await during(async () => expect((await put(owner, agent.id, await plainPng(30, 40), "image/png")).status).toBe(200), 1)).toEqual([404, false]);
    expect(await during(() => api(app, owner, "DELETE", `/api/agents/${agent.id}/look?rev=2`), 2)).toEqual([404, false]);
  });

  it("a member who has left no longer sees it", async () => {
    const { agent, co, g } = await world("lk_left");
    await db.query("update memberships set left_seq = 1 where conversation_id = $1 and principal_id = $2", [g, co.id]);
    expect(await status(co, agent.id)).toBe(404);
  });
});

describe("replacement, removal and the Agent's deletion purge the old files and the text", () => {
  it("a replacement: revision 2, the old files deleted and unreachable, the description cleared; when the delete fails the old keys stay held and the sweep removes them (the current ones are never swept)", async () => {
    const { owner, agent, look } = await withLook("lk_repl");
    await db.query("update agent_looks set description = $2, description_source = 'owner' where agent_id = $1", [agent.id, DESCRIPTION_SECRET]);
    const res = await put(owner, agent.id, await plainPng(300, 400), "image/png");
    expect(res.json.look).toEqual({ revision: 2, state: "shown", description: "", source: null, job: "no_model", held: false, writer: false });
    const now = (await row(agent.id))!;
    expect([now.description, now.description_source]).toEqual(["", null]);
    expect([await stored(look.full_key!), await stored(look.card_key!)]).toEqual([null, null]);
    expect(await pending([look.full_key!, look.card_key!])).toEqual([]);
    expect((await fetchLook(owner, agent.id, "full", 1)).status).toBe(404);

    // Now the delete of the old files fails: they stay held (pending), unreachable, until the sweep.
    probe.failDelete.add(now.full_key!);
    probe.failDelete.add(now.card_key!);
    expect((await put(owner, agent.id, await plainPng(30, 40), "image/png")).json.look.revision).toBe(3);
    expect(await pending([now.full_key!, now.card_key!])).toEqual([now.full_key!, now.card_key!].sort());
    expect((await fetchLook(owner, agent.id, "card", 2)).status).toBe(404);
    probe.failDelete.clear();
    const latest = (await row(agent.id))!;
    // A stray hold on a current key: the sweep keeps that file.
    await db.query("insert into pending_blobs (key, created_at) values ($1, now() - interval '1 day')", [latest.card_key]);
    await db.query("update pending_blobs set created_at = now() - interval '1 day' where key = any($1::text[])", [[now.full_key, now.card_key]]);
    const swept = await sweepPendingBlobs({ db, blobs }, 60_000, { error: () => {} });
    expect(swept).toBe(2);
    expect([await stored(now.full_key!), await stored(now.card_key!)]).toEqual([null, null]);
    expect(await stored(latest.card_key!)).not.toBeNull();
    expect(await pending([now.full_key!, now.card_key!, latest.card_key!])).toEqual([]);
  });

  it("a removal: state none, the next revision, files and text gone, the owner's view null, 404 for every size and revision; idempotent; the next upload goes on from the revision", async () => {
    const { owner, agent, look } = await withLook("lk_rm");
    await db.query("update agent_looks set description = $2, description_source = 'writer' where agent_id = $1", [agent.id, DESCRIPTION_SECRET]);
    const res = await api(app, owner, "DELETE", `/api/agents/${agent.id}/look?rev=1`);
    expect(res).toEqual({ status: 200, json: { look: null } });
    expect(await row(agent.id)).toMatchObject({ revision: 2, state: "none", full_key: null, card_key: null, description: "", description_source: null });
    expect([await stored(look.full_key!), await stored(look.card_key!)]).toEqual([null, null]);
    expect(await pending([look.full_key!, look.card_key!])).toEqual([]);
    for (const rev of [1, 2]) for (const size of ["card", "full"]) expect((await fetchLook(owner, agent.id, size, rev)).status).toBe(404);
    expect((await api(app, owner, "GET", `/api/agents/${agent.id}`)).json.look).toBeNull();
    // Nothing left to take away: the same answer, whatever revision the request was shown.
    expect(await api(app, owner, "DELETE", `/api/agents/${agent.id}/look?rev=1`)).toEqual({ status: 200, json: { look: null } });
    expect((await row(agent.id))!.revision).toBe(2);
    expect((await put(owner, agent.id, await plainPng(8, 8), "image/png")).json.look.revision).toBe(3);
  });

  // Review finding 6 (2026-12-07): the removal names the revision it was shown, compared under the look's lock, so a tab showing an
  // older picture never takes away a replacement made elsewhere.
  it("a removal of another revision than the current one is 409 look_changed and changes nothing; without a revision it is 400", async () => {
    const { owner, agent } = await withLook("lk_rm_stale");
    expect((await put(owner, agent.id, await plainPng(30, 40), "image/png")).json.look.revision).toBe(2);
    await db.query("update agent_looks set description = $2, description_source = 'owner' where agent_id = $1", [agent.id, DESCRIPTION_SECRET]);
    const replaced = (await row(agent.id))!;
    expect(await api(app, owner, "DELETE", `/api/agents/${agent.id}/look?rev=1`)).toMatchObject({ status: 409, json: { error: "look_changed" } });
    expect(await row(agent.id)).toEqual(replaced);
    expect([await stored(replaced.full_key!), await stored(replaced.card_key!)].map((b) => b !== null)).toEqual([true, true]);
    expect(await pending([replaced.full_key!, replaced.card_key!])).toEqual([]);
    for (const query of ["", "?rev=0", "?rev=two"]) expect((await api(app, owner, "DELETE", `/api/agents/${agent.id}/look${query}`)).status).toBe(400);
    expect(await row(agent.id)).toEqual(replaced);
    expect((await api(app, owner, "DELETE", `/api/agents/${agent.id}/look?rev=2`)).status).toBe(200);
    expect((await row(agent.id))!.state).toBe("none");
  });

  it("a removal whose file delete fails leaves the old keys held in pending_blobs (marked in the same transaction)", async () => {
    const { owner, agent, look } = await withLook("lk_rm_fail");
    probe.failDelete.add(look.full_key!);
    probe.failDelete.add(look.card_key!);
    expect((await api(app, owner, "DELETE", `/api/agents/${agent.id}/look?rev=1`)).status).toBe(200);
    expect(await pending([look.full_key!, look.card_key!])).toEqual([look.full_key!, look.card_key!].sort());
    expect((await fetchLook(owner, agent.id, "full", 1)).status).toBe(404);
  });

  it("deleting the Agent drops its look in the same transaction: files deleted (or held when that fails), text gone", async () => {
    const { owner, agent, look } = await withLook("lk_del");
    await db.query("update agent_looks set description = $2, description_source = 'owner' where agent_id = $1", [agent.id, DESCRIPTION_SECRET]);
    probe.failDelete.add(look.card_key!);
    expect((await api(app, owner, "DELETE", `/api/agents/${agent.id}`)).status).toBe(200);
    expect(await row(agent.id)).toMatchObject({ revision: 2, state: "none", full_key: null, card_key: null, description: "" });
    expect(await stored(look.full_key!)).toBeNull();
    expect(await pending([look.full_key!, look.card_key!])).toEqual([look.card_key!]);
    expect((await fetchLook(owner, agent.id, "card", 1)).status).toBe(404);
  });
});

// Review finding 1 (2026-12-07): the swap's COMMIT may succeed with its answer lost (the connection dropped at COMMIT). Asked once, as
// the pictures in chat do (images/pipeline.ts): the row naming the new files IS the commit; not naming them, they are discarded; not
// known, they are left to the reference-aware sweep.
describe("an upload whose COMMIT answer was lost", () => {
  /**
   * `db` whose first transaction runs its work, then commits it (`committed`) or rolls it back, and answers with a lost connection either
   * way; `readFails`: everything after that fails too (the connection is not back yet).
   */
  const droppedAtCommit = ({ committed, readFails }: { committed: boolean; readFails: boolean }): Db => {
    let broken = false;
    let dropped = false;
    const lost = () => Object.assign(new Error("Connection terminated unexpectedly"), { code: undefined });
    return {
      ...db,
      query: ((text: string, values?: unknown[]) => (broken ? Promise.reject(lost()) : db.query(text, values))) as Db["query"],
      tx: (async (fn: (t: Tx) => Promise<unknown>) => {
        if (broken) throw lost();
        if (dropped) return db.tx(fn);
        dropped = true;
        const undo = new Error("rolled back");
        await db.tx(async (t) => {
          await fn(t);
          if (!committed) throw undo;
        }).catch((err: unknown) => {
          if (err !== undo) throw err;
        });
        broken = readFails;
        throw lost();
      }) as Db["tx"],
    } as Db;
  };
  const upload = async (agentId: string, d: Db) =>
    storeLookFiles({ db: d, blobs }, { error: () => {} }, await lookFilesOf(await plainPng(40, 60)), (t, keys) => swapLook(t, agentId, keys, "no_model")).then(
      (row) => ({ row }),
      (err: unknown) => ({ err }),
    );
  /** The two keys the last upload wrote (`full`, then `card`). */
  const written = () => probe.puts.slice(-2).map((p) => p.key);

  it("committed: the row names the new files, so they are kept and the upload is the answer (nothing deleted, nothing left held)", async () => {
    const { agent, look } = await withLook("lk_ack_kept");
    const out = await upload(agent.id, droppedAtCommit({ committed: true, readFails: false }));
    const [full, card] = written();
    const now = (await row(agent.id))!;
    expect([now.revision, now.full_key, now.card_key]).toEqual([2, full, card]);
    expect(out).toEqual({ row: expect.objectContaining({ agent_id: agent.id, revision: 2, full_key: full, card_key: card }) });
    expect([await stored(full!), await stored(card!)].map((b) => b !== null)).toEqual([true, true]);
    expect(await pending([full!, card!])).toEqual([]);
    // The previous files were held in that transaction: the sweep's now.
    expect(await pending([look.full_key!, look.card_key!])).toEqual([look.full_key!, look.card_key!].sort());
  });

  it("rolled back: the row does not name them, so they are discarded and the error stands; the look is as it was", async () => {
    const { agent, look } = await withLook("lk_ack_gone");
    const out = await upload(agent.id, droppedAtCommit({ committed: false, readFails: false }));
    const [full, card] = written();
    expect(out).toEqual({ err: expect.objectContaining({ message: "Connection terminated unexpectedly" }) });
    expect(await row(agent.id)).toMatchObject({ revision: 1, full_key: look.full_key, card_key: look.card_key });
    expect([await stored(full!), await stored(card!)]).toEqual([null, null]);
    expect(await pending([full!, card!])).toEqual([]);
  });

  it("not known (the read fails too): nothing is deleted; held, the sweep takes them unless a row names them", async () => {
    for (const committed of [false, true]) {
      const { agent } = await withLook(`lk_ack_unknown_${committed}`);
      const out = await upload(agent.id, droppedAtCommit({ committed, readFails: true }));
      const [full, card] = written();
      expect(out).toEqual({ err: expect.objectContaining({ message: "Connection terminated unexpectedly" }) });
      expect([await stored(full!), await stored(card!)].map((b) => b !== null)).toEqual([true, true]);
      expect(await pending([full!, card!])).toEqual(committed ? [] : [full!, card!].sort());
      await db.query("update pending_blobs set created_at = now() - interval '1 day' where key = any($1::text[])", [[full, card]]);
      await sweepPendingBlobs({ db, blobs }, 60_000, { error: () => {} });
      expect([await stored(full!), await stored(card!)].map((b) => b !== null)).toEqual([committed, committed]);
    }
  });
});

/** Everything pushed to `s` before now (one socket, in order) has arrived once its pong has. */
async function settled(s: Awaited<ReturnType<typeof connect>>): Promise<void> {
  await app.realtime.idle();
  const from = s.events.length;
  s.send(JSON.stringify({ type: "ping" }));
  await s.next((e) => e.type === "pong", { from });
}

describe("pushes carry lookRevision per recipient", () => {
  // Review finding 2 (2026-12-07): a 0 only withdraws what that recipient could see before; when what they may see did not change, they
  // are told nothing — a blocked co-member never learns that a look they may not see was uploaded, replaced or removed.
  it("an upload, a replacement and a removal reach the owner and a co-member with the revision each may see (0 once gone); a blocked co-member, who could never see it, hears nothing of it", async () => {
    const owner = await signUp(app, "lk_push");
    const [co, blocked] = [await signUp(app, "lk_push_co"), await signUp(app, "lk_push_bl")];
    const agent = await mustCreateAgent(app, owner);
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [agent.id]);
    const g = await group(app, owner, "pushes", [co, blocked]);
    await seat(g, agent.id);
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [blocked.id, owner.id]);
    const [so, sc, sb] = [await connect(app, owner), await connect(app, co), await connect(app, blocked)];
    const isLook = (e: Push) => e.type === "principal" && (e as unknown as { id: string }).id === agent.id && "lookRevision" in e;

    expect((await put(owner, agent.id, await plainPng(20, 20), "image/png")).status).toBe(200);
    expect(await so.next(isLook)).toMatchObject({ type: "principal", id: agent.id, lookRevision: 1 });
    expect(await sc.next(isLook)).toMatchObject({ type: "principal", id: agent.id, lookRevision: 1 });
    expect(await so.next((e) => e.type === "agent")).toEqual({ type: "agent", id: agent.id });

    let from = sc.events.length;
    expect((await put(owner, agent.id, await plainPng(24, 20), "image/png")).status).toBe(200);
    expect(await sc.next(isLook, { from })).toMatchObject({ lookRevision: 2 });

    from = sc.events.length;
    expect((await api(app, owner, "DELETE", `/api/agents/${agent.id}/look?rev=2`)).status).toBe(200);
    expect(await sc.next(isLook, { from })).toMatchObject({ lookRevision: 0 });
    await settled(sb);
    expect(sb.events.filter(isLook)).toEqual([]);

    // An avatar change of an Agent with a look tells each recipient its revision too.
    expect((await put(owner, agent.id, await plainPng(20, 20), "image/png")).status).toBe(200);
    const after = sc.events.length;
    const avatar = await app.inject({ method: "PUT", url: `/api/agents/${agent.id}/avatar`, headers: { cookie: owner.cookie, "content-type": "image/png" }, payload: PNG });
    expect(avatar.statusCode).toBe(200);
    expect(await sc.next((e) => e.type === "principal" && (e as unknown as { avatarVersion: number }).avatarVersion === 1, { from: after })).toMatchObject({ lookRevision: 4 });
  });

  // L1 fix round, finding 1: a look push names the Agent (its id and its owner-qualified handle). Discovery alone is no reason to be told
  // of an Agent: only whoever already knows it is — its owner, a co-member, a blocker (agentSeenSql without discovery), and whoever was
  // served its look while connected. The last ones also get the clearing 0 when the Agent is deleted, though discovery then fails.
  it("an Agent discoverable to everyone: a connected stranger who never opened its look hears nothing of it; one who opened it hears each change, and 0 on the Agent's deletion", async () => {
    const owner = await signUp(app, "lk_aud");
    const [quiet, opener] = [await signUp(app, "lk_aud_q"), await signUp(app, "lk_aud_o")];
    const agent = await mustCreateAgent(app, owner);
    const [so, sq, sv] = [await connect(app, owner), await connect(app, quiet), await connect(app, opener)];
    const isLook = (e: Push) => e.type === "principal" && (e as unknown as { id: string }).id === agent.id && "lookRevision" in e;
    const named = (s: { events: Push[] }) => s.events.filter((e) => JSON.stringify(e).includes(agent.id));

    expect((await put(owner, agent.id, await plainPng(20, 20), "image/png")).status).toBe(200);
    expect(await so.next(isLook)).toMatchObject({ lookRevision: 1 });
    await settled(sq);
    await settled(sv);
    expect([named(sq), named(sv)]).toEqual([[], []]);

    // The opener is served the card (it is discoverable to them): from now on they hear of it.
    expect((await fetchLook(opener, agent.id, "card", 1)).status).toBe(200);
    expect((await put(owner, agent.id, await plainPng(30, 30), "image/png")).status).toBe(200);
    expect(await sv.next(isLook)).toMatchObject({ id: agent.id, lookRevision: 2 });
    await settled(sq);
    expect(named(sq)).toEqual([]);

    const from = sv.events.length;
    expect((await api(app, owner, "DELETE", `/api/agents/${agent.id}`)).status).toBe(200);
    expect(await sv.next(isLook, { from })).toMatchObject({ id: agent.id, lookRevision: 0 });
    await settled(sq);
    expect(named(sq)).toEqual([]);
  });
});

describe("logs", () => {
  it("nothing of a look is logged but ids and codes: no description, no EXIF text, no decoder message, no bytes", async () => {
    lines.length = 0;
    const { owner, agent } = await withLook("lk_log");
    await db.query("update agent_looks set description = $2, description_source = 'owner' where agent_id = $1", [agent.id, DESCRIPTION_SECRET]);
    await put(owner, agent.id, pngClaiming(10_000, 10_000), "image/png");
    await put(owner, agent.id, Buffer.from(`${GPS_MARK} not an image`), "image/png");
    await fetchLook(owner, agent.id, "card", 1);
    await fetchLook(owner, agent.id, "card", 7);
    probe.failDelete.add((await row(agent.id))!.full_key!);
    expect((await api(app, owner, "DELETE", `/api/agents/${agent.id}/look?rev=1`)).status).toBe(200);
    const text = lines.join("\n");
    expect(text.length).toBeGreaterThan(0);
    for (const secret of [DESCRIPTION_SECRET, GPS_MARK, "Exif", "pixel limit", "vips", "RIFF", "WEBP"]) expect([secret, text.includes(secret)]).toEqual([secret, false]);
  });

  // L1 fix round, finding 6: a storage error's message and stack can carry the store's path; a failed blob deletion logs the key and a
  // fixed outcome code, in the discard and in the sweep alike.
  it("a failed blob deletion logs the key and an outcome code, never the storage error's message or stack", async () => {
    const { owner, agent, look } = await withLook("lk_log_del");
    probe.failDelete.add(look.full_key!);
    probe.failDelete.add(look.card_key!);
    lines.length = 0;
    expect((await api(app, owner, "DELETE", `/api/agents/${agent.id}/look?rev=1`)).status).toBe(200);
    const swept: Array<Record<string, unknown>> = [];
    await db.query("update pending_blobs set created_at = now() - interval '1 day' where key = any($1::text[])", [[look.full_key, look.card_key]]);
    await sweepPendingBlobs({ db, blobs }, 60_000, { error: (details) => void swept.push(details) });
    probe.failDelete.clear();
    const discard = lines.filter((l) => l.includes(look.full_key!) || l.includes(look.card_key!));
    expect(discard.length).toBeGreaterThan(0);
    const sweep = swept.filter((d) => d.key === look.full_key || d.key === look.card_key).map((d) => JSON.stringify(d));
    expect(sweep.length).toBe(2);
    for (const [line, code] of [...discard.map((l) => [l, "blob_delete_failed"] as const), ...sweep.map((l) => [l, "blob_sweep_failed"] as const)]) {
      expect(line).toContain(`"outcome":"${code}"`);
      for (const secret of ["simulated blob store outage", "EIO", "stack", "at "]) expect([secret, line.includes(secret)]).toEqual([secret, false]);
    }
  });
});

describe("storage failures", () => {
  // Review LOOK-18: a file store's error names the file's path (its message, its `path`); what reaches the error log is its code alone.
  it("a file that cannot be read, or written, for another reason than being gone: 500, and the log has its code, never the store's path", async () => {
    const { owner, agent } = await withLook("lk_log_fs");
    const PATH = "/srv/STORE_CANARY/look-0000";
    const refused = () => Object.assign(new Error(`EACCES: permission denied, open '${PATH}'`), { code: "EACCES", path: PATH, errno: -13, syscall: "open" });
    lines.length = 0;
    probe.beforeGet = () => {
      throw refused();
    };
    expect((await fetchLook(owner, agent.id, "full", 1)).status).toBe(500);
    probe.beforeGet = undefined;
    probe.onPut = () => {
      throw refused();
    };
    expect((await put(owner, agent.id, await plainPng(20, 20), "image/png")).status).toBe(500);
    probe.onPut = undefined;
    const text = lines.join("\n");
    expect(text).toContain("EACCES");
    expect(text).not.toContain("STORE_CANARY");
    // Nothing of the failed upload is left: the look is as it was.
    expect((await row(agent.id))!.revision).toBe(1);
  });
});

// Review LOOK-T (L1): what the storage tests above would not have caught.
describe("the storage's guarantees, each pinned", () => {
  /** Runs `before(key)` ahead of each blob the server writes while `fn` runs (the store's own `put` is put back after). */
  async function aheadOfWrites<T>(before: (key: string) => Promise<void>, fn: () => Promise<T>): Promise<T> {
    const write = blobs.put;
    blobs.put = async (key, body) => {
      await before(key);
      return write(key, body);
    };
    try {
      return await fn();
    } finally {
      blobs.put = write;
    }
  }

  it("the Agent deleted while its upload is being written: the swap, under the Agent's lock, refuses it (409) and the new files are discarded", async () => {
    const { owner, agent, look } = await withLook("lk_t_recheck");
    let deleted = false;
    const res = await aheadOfWrites(
      async () => {
        if (deleted) return;
        deleted = true;
        await db.query("update agents set deleted_at = now() where principal_id = $1", [agent.id]);
      },
      async () => put(owner, agent.id, await plainPng(30, 30), "image/png"),
    );
    expect(res).toEqual({ status: 409, json: { error: "agent_deleted" } });
    const fresh = probe.puts.slice(-2).map((p) => p.key);
    expect(fresh).toHaveLength(2);
    expect([await stored(fresh[0]!), await stored(fresh[1]!)]).toEqual([null, null]);
    expect(await pending(fresh)).toEqual([]);
    expect(await row(agent.id)).toMatchObject({ revision: 1, full_key: look.full_key, card_key: look.card_key });
  });

  it("the new files are held (committed, seen from another connection) before a byte of them is written", async () => {
    const { owner, agent } = await withLook("lk_t_holds");
    const heldAtWrite: boolean[] = [];
    const res = await aheadOfWrites(
      async (key) => void heldAtWrite.push((await db.query("select 1 from pending_blobs where key = $1", [key])).rowCount === 1),
      async () => put(owner, agent.id, await plainPng(30, 30), "image/png"),
    );
    expect(res.status).toBe(200);
    expect(heldAtWrite).toEqual([true, true]);
  });

  it("the sweep keeps a held key the look still names: its full file as well as its card", async () => {
    const { agent } = await withLook("lk_t_sweep");
    const now = (await row(agent.id))!;
    await db.query("insert into pending_blobs (key, created_at) values ($1, now() - interval '1 day'), ($2, now() - interval '1 day')", [now.full_key, now.card_key]);
    await sweepPendingBlobs({ db, blobs }, 60_000, { error: () => {} });
    expect([await stored(now.full_key!), await stored(now.card_key!)].map((b) => b !== null)).toEqual([true, true]);
    expect(await pending([now.full_key!, now.card_key!])).toEqual([]);
  });
});

describe("friends see no more than before", () => {
  it("the owner's friend who shares no conversation with the Agent and to whom it is not discoverable does not see it", async () => {
    const { owner, agent } = await withLook("lk_friend");
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [agent.id]);
    const friend = await signUp(app, "lk_friend_f");
    await befriend(app, owner, friend);
    expect((await fetchLook(friend, agent.id, "card", 1)).status).toBe(404);
  });
});
