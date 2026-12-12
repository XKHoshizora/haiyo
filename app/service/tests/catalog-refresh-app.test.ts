import { expect, it, vi } from "vitest";
import { MODELS_URL } from "../src/providers/catalog-reduction.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * The timer and both indexes are exercised without Postgres in catalog-refresh.test.ts. This one goes through buildApp
 * too: readiness must not wait for a download, and even with the worker off the catalogue belongs to the app.
 */
const fetcher = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
const { app } = useApp({ agentWorker: false, env: { CATALOG_REFRESH: '{"enabled":true}' }, catalogFetch: fetcher, catalogRandom: () => 0 });

it("the service is ready while its first catalogue download is still waiting", async () => {
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  expect(fetcher.mock.calls[0]![0]).toBe(MODELS_URL);
  expect(fetcher.mock.calls[0]![1]!.signal!.aborted).toBe(false);
  expect(app.deps.config.catalogRefresh.intervalMs).toBe(3_600_000);
});
