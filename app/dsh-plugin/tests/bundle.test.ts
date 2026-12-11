// The shipped files (dist/, made by `node build.mjs`): each parses; the Host half loads, starts the REAL worker bundle in a worker thread
// and carries a page call to it; the page bundle registers its sidebar entry and page and says the spec's words. No DSH, no network:
// the worker is given a site on 127.0.0.1 and no key, so it connects nowhere.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { after, describe, test } from "node:test";
import { removeDir, tempDir, until } from "./helpers.ts";

const DIST = join(import.meta.dirname, "..", "dist");
const built = ["index.mjs", "worker.mjs", "client.js"].every((f) => existsSync(join(DIST, f)));

describe("the shipped bundles", { skip: built ? false : "dist/ not built — run `node build.mjs`" }, () => {
  const dir = tempDir();
  const disposers: Array<() => void> = [];
  after(() => {
    for (const d of disposers) d();
    removeDir(dir);
  });

  test("each parses as the JavaScript it is shipped as", () => {
    for (const f of ["index.mjs", "worker.mjs", "client.js"]) {
      const r = spawnSync(process.execPath, ["--check", join(DIST, f)], { encoding: "utf8" });
      assert.equal(r.status, 0, `${f}: ${r.stderr}`);
    }
  });

  test("the Host half loads, starts the real worker, and a page call reaches it and comes back", async () => {
    const mod = (await import(pathToFileURL(join(DIST, "index.mjs")).href)) as { name: string; inject: unknown; apply(ctx: unknown, config: unknown): void };
    assert.equal(mod.name, "haiyo-dsh");
    assert.ok(Array.isArray(mod.inject));
    const logs: string[] = [];
    const routes = new Map<string, { fetch(r: Request): Promise<Response> }>();
    const ctx = {
      get: (name: string) => (name === "dshHomePath" ? (sub: string) => join(dir, sub) : undefined),
      effect: (fn: () => () => void) => void disposers.push(fn()),
      inject: (_n: string[], fn: (c: unknown) => void) => fn({ connection: { fetch: { register: (r: { path: string; fetch(r: Request): Promise<Response> }) => void routes.set(r.path, r) } } }),
      logger: { info: (m: string) => void logs.push(m), warn: (m: string) => void logs.push(m) },
    };
    mod.apply(ctx, { site: "http://127.0.0.1:9" });
    await until(() => logs.includes("haiyo-dsh: worker started"), "the worker's start", 10_000);
    const call = async (name: string, payload: unknown) => {
      const res = await routes.get(`/api/haiyo/${name}`)!.fetch(
        new Request(`http://dsh.local/api/haiyo/${name}`, { method: "POST", body: JSON.stringify({ type: "client-request", rpcId: "r", method: `haiyo/${name}`, payload }) }),
      );
      return ((await res.json()) as { result: { ok: boolean; value: unknown } }).result;
    };
    assert.deepEqual(await call("status", {}), { ok: true, value: { connected: false, online: false, route: null, answersToday: 0, site: "http://127.0.0.1:9", notice: null } });
    assert.deepEqual(await call("pair-start", { code: "nope" }), { ok: true, value: { ok: false, why: "bad_code" } });
    // Nothing logged carried a word of what was asked.
    assert.ok(logs.every((l) => !l.includes("nope")));
  });

  test("the page registers 「Haiyo」 in the sidebar and its page, and says the spec's words", () => {
    let factory: ((require: (id: string) => unknown) => Record<string, any>) | null = null;
    runInNewContext(readFileSync(join(DIST, "client.js"), "utf8"), { window: { __ModuleLoader__: { load: (m: { id: string; factory: typeof factory }) => (assert.equal(m.id, "haiyo-dsh"), (factory = m.factory)) } } });
    const el = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props: props ?? {}, children });
    const react = { createElement: el, useState: (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v, () => {}], useEffect: () => {}, useCallback: (f: unknown) => f, useRef: (v: unknown) => ({ current: v }) };
    const plugin = factory!((id) => {
      assert.equal(id, "react");
      return react;
    });
    assert.equal(plugin.name, "haiyo-dsh-client");
    const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
    assert.deepEqual(plain(plugin.inject), ["slots", "connection"]);
    const registered: Array<[Record<string, unknown>, unknown]> = [];
    const slots = {
      inject: (_name: string, fn: () => unknown) => fn(),
      register: (entry: Record<string, unknown>, component: unknown) => (registered.push([entry, component]), () => {}),
    };
    plugin.apply({ slots, connection: { rpc: { call: async () => ({ ok: false }) } }, effect: (fn: () => unknown) => fn(), inject: (_n: string[], fn: (c: unknown) => unknown) => fn({ slots }) });
    assert.deepEqual(plain(registered.map(([e]) => e)), [
      { name: "main", key: "haiyo-dsh" },
      { name: "sidebar.panellist", id: "haiyo-dsh", order: 20, label: "Haiyo" },
    ]);

    /** The words a component tree says (function components called with the hooks above). */
    const words = (node: any): string[] => {
      if (node === null || node === undefined || node === false) return [];
      if (typeof node === "string" || typeof node === "number") return [String(node)];
      if (Array.isArray(node)) return node.flatMap(words);
      if (typeof node.type === "function") return words(node.type({ ...node.props, children: node.children }));
      return node.children.flatMap(words);
    };
    const page = registered[0]![1] as () => unknown;
    assert.ok(words(page()).includes("正在读取…"));
    // The two states, rendered from the page's own parts.
    const status = { connected: true, online: true, route: { provider: "p", model: "m" }, answersToday: 3, site: "https://haiyo.org", notice: null };
    const text = words({ type: findComponent(factory!, react, "Connected"), props: { status, refresh: () => {} }, children: [] }).join("\n");
    for (const line of ["在线", "今天回答了 3 次", "打开 Haiyo", "在这台电脑上断开", "Haiyo 的对话用不了这台电脑上的任何工具和文件", "只有你自己找它，它才回答；别人的话先成为留言，由你放行", "回答由你在这里选的模型线路生成；你装的其他插件能看到这些调用"]) {
      assert.ok(text.includes(line), line);
    }
    const start = words({ type: findComponent(factory!, react, "NotConnected"), props: { status: { ...status, connected: false }, refresh: () => {} }, children: [] }).join("\n");
    assert.ok(start.includes("连接 Haiyo"));
  });
});

/** A component of the page bundle by its name: the page's own tree reaches it once its status says so. */
function findComponent(factory: (require: (id: string) => unknown) => Record<string, any>, react: Record<string, unknown>, name: string): (props: any) => unknown {
  let found: ((props: any) => unknown) | null = null;
  const spy = {
    ...react,
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => {
      if (typeof type === "function" && type.name === name) found = type as (props: any) => unknown;
      return (react.createElement as (...a: unknown[]) => unknown)(type, props, ...children);
    },
    useState: (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v === null ? { connected: name === "Connected", online: true, route: null, answersToday: 0, site: "", notice: null } : v, () => {}],
  };
  const plugin = factory(() => spy);
  let page: (() => unknown) | null = null;
  const slots = { inject: (_n: string, fn: () => unknown) => fn(), register: (e: Record<string, unknown>, c: unknown) => (e.name === "main" && (page = c as () => unknown), () => {}) };
  plugin.apply({ slots, connection: {}, effect: (fn: () => unknown) => fn(), inject: (_n: string[], fn: (c: unknown) => unknown) => fn({ slots }) });
  page!();
  assert.ok(found, `component ${name}`);
  return found!;
}
