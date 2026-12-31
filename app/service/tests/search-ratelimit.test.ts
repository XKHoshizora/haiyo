import { describe, expect, it } from "vitest";
import { encodeSearchCursor } from "../src/messages/search.ts";
import { api, befriend, signUp } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";

// Scale 1: 30 searches per minute per principal, both search routes together; 120 lists.
const { app } = useApp({ env: { RATE_LIMIT_SCALE: "1" } });

describe("search rate limit", () => {
  it("allows 30 searches per minute per principal across both routes, then 429 rate_limited; others unaffected", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const { conversationId: dm } = await befriend(app, a, b);
    for (let i = 1; i <= 30; i++) {
      const url = i % 2 ? `/api/conversations/${dm}/search?q=x` : "/api/search?q=x";
      expect((await api(app, a, "GET", url)).status).toBe(200);
    }
    expect(await api(app, a, "GET", "/api/search?q=x")).toMatchObject({ status: 429, json: { error: "rate_limited" } });
    expect(await api(app, a, "GET", `/api/conversations/${dm}/search?q=x`)).toMatchObject({
      status: 429,
      json: { error: "rate_limited" },
    });
    expect((await api(app, b, "GET", "/api/search?q=x")).status).toBe(200);
    // Going on with a search is not a new one: the page does it by itself, as often as it takes to come to the beginning.
    const before = encodeSearchCursor({ createdAt: "2026-01-01T00:00:00.000000Z", conversationId: dm, seq: 5 });
    for (const url of [`/api/search?q=x&before=${before}`, `/api/conversations/${dm}/search?q=x&before=5`]) expect((await api(app, a, "GET", url)).status).toBe(200);
  });

  it("a search by kind or sender is one like any other; the calendar counts with the lists, 120 a minute, and not with the searches", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const { conversationId: dm } = await befriend(app, a, b);
    const status = async (path: string) => (await api(app, a, "GET", `/api/conversations/${dm}/${path}`)).status;
    for (let i = 1; i <= 30; i++) expect(await status(i % 2 ? "search?kind=picture" : `search?from=${b.id}`)).toBe(200);
    expect(await status("search?kind=link")).toBe(429);
    const seen: number[] = [];
    for (let i = 1; i <= 121; i++) seen.push(await status(i % 2 ? "days?month=2026-10" : "messages"));
    expect([seen.filter((s) => s === 200).length, seen.at(-1)]).toEqual([120, 429]);
  });
});
