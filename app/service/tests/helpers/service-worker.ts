import { readFileSync } from "node:fs";
import path from "node:path";
import type { BrowserNotice } from "../../src/push/web.ts";

/** What a browser shows of a notification, and whether it made a sound. */
export interface Showing {
  title: string;
  body: string;
  silent: boolean;
}

/**
 * A browser with none of the site's pages open, running the service worker the site hands out (app/web/public/sw.js, as it is served): what
 * it shows of the pushes it is handed, in their order, and what stands on its screen after the last. (The worker's own tests, with pages
 * open, repeats and clicks: app/web/tests/sw.test.js.)
 */
export async function shownByWorker(pushes: readonly BrowserNotice[]): Promise<{ showings: Showing[]; standing: Showing[] }> {
  const source = readFileSync(path.join(import.meta.dirname, "..", "..", "..", "web", "public", "sw.js"), "utf8");
  type Notification = Showing & { tag: string; data: unknown; close(): void };
  let standing: Notification[] = [];
  const showings: Notification[] = [];
  const listeners: Record<string, (event: unknown) => void> = {};
  const self = {
    location: new URL("https://haiyo.example/sw.js"),
    clients: { matchAll: async () => [], claim: async () => {}, openWindow: async () => null },
    skipWaiting: () => {},
    registration: {
      getNotifications: async ({ tag }: { tag?: string } = {}) => standing.filter((n) => tag === undefined || n.tag === tag),
      showNotification: async (title: string, options: Omit<Notification, "title" | "close">) => {
        const n: Notification = { title, ...options, close: () => void (standing = standing.filter((other) => other !== n)) };
        standing.push(n);
        showings.push(n);
      },
    },
    addEventListener: (name: string, fn: (event: unknown) => void) => void (listeners[name] = fn),
  };
  new Function("self", source)(self);
  for (const push of pushes) {
    const waits: Promise<unknown>[] = [];
    listeners.push!({ data: { json: () => structuredClone(push) }, waitUntil: (p: Promise<unknown>) => void waits.push(p) });
    await Promise.all(waits);
  }
  const plain = ({ title, body, silent }: Notification): Showing => ({ title, body, silent });
  return { showings: showings.map(plain), standing: standing.map(plain) };
}
