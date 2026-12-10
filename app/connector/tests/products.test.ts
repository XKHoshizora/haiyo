// ONE CONNECTOR, SEVERAL PRODUCTS (docs/design/2026-12-10-connector-several-products.md, Order step 1): Claude Code is the only record
// shipped; every case of two products here uses FAKE records (never a real binary), and every site is a stand-in (in-memory sockets, a
// local HTTP server). What is held: both stored pairing formats read as Claude Code; the product the site bound is kept with the pairing;
// a `ready` naming another product stops that connection before anything is accepted; one instance per product, each with its own
// vendor's key alone; a missing product ends only its own runs; `--model` for one product only; keys and their forgetting per vendor.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { KeychainApiKeys, VENDOR_ID_BEFORE_VENDORS, type ApiKeyStore, type ForgetOutcome } from "../src/apikey.ts";
import { connectForReal, main, ON_LINE, type MainIo, type WindowPlan } from "../src/main.ts";
import { PRODUCT_BEFORE_PRODUCTS } from "../src/products/ids.ts";
import { ANTHROPIC, CLAUDE_CODE, PRODUCTS, VENDORS } from "../src/products/index.ts";
import type { BuildOptions, BuiltProduct, ProductRecord, RunEnd, RunInput, Vendor } from "../src/products/product.ts";
import { ConnectorClient, SUBPROTOCOL } from "../src/protocol/client.ts";
import { FileKeyStore, newKey, type KeyStore, type StoredKey } from "../src/protocol/key.ts";
import { pairingCheck, waitForConfirmation } from "../src/protocol/pairing.ts";
import type { OpenSocket, WsSocket } from "../src/protocol/ws.ts";
import { takeApiKeys } from "../src/secret.ts";
import { envelope, mcp, removeDir, tempDir } from "./helpers.ts";

const dirs: string[] = [];
after(() => dirs.forEach(removeDir));
const SITE = "https://haiyo.test";
const tick = () => new Promise((r) => setImmediate(r));
const settle = async (n = 20) => {
  for (let i = 0; i < n; i += 1) await tick();
};

// ───────── fakes

/** A product that records what it was built with and every start, and answers at once (its id as the text). */
class FakeProduct implements BuiltProduct {
  starts: RunInput[] = [];
  readonly id: string;
  readonly opts: BuildOptions;
  constructor(id: string, opts: BuildOptions) {
    this.id = id;
    this.opts = opts;
  }
  canLaunch(billing: string): boolean {
    return billing !== "key" || this.opts.apiKey !== null;
  }
  start(run: RunInput) {
    this.starts.push(run);
    const end: RunEnd = { ok: true, text: `answer of ${this.id}`, truncated: false, seen: run.billing === "key" ? "key" : "subscription" };
    return { done: Promise.resolve(end), kill: () => {} };
  }
}

/** A FAKE product record (tests only): found or not, its own vendor, its own model rule; every instance built is kept. */
function fakeRecord(id: string, vendor: Vendor | null, o: { installed?: boolean; bounds?: boolean; model?: RegExp } = {}) {
  const built: FakeProduct[] = [];
  const record: ProductRecord = {
    id,
    name: `假产品-${id}`,
    process: id,
    find: () => (o.installed === false ? null : { command: `C:\\fake\\${id}.exe`, args: [] }),
    build: (opts) => {
      const p = new FakeProduct(id, opts);
      built.push(p);
      return p;
    },
    vendor,
    model: { check: (m) => (o.model ?? /^[a-z]+-[a-z0-9]+$/).test(m), safe: `${id.replace(/_/g, "")}-safe`, rule: "形如 x-1" },
    boundsKeyLaunch: o.bounds ?? true,
  };
  return { record, built };
}
const V1: Vendor = { id: "fakevendorone", name: "假厂商一", envVar: "FAKE_ONE_API_KEY" };
const V2: Vendor = { id: "fakevendortwo", name: "假厂商二", envVar: "FAKE_TWO_API_KEY" };

/** A protected store stand-in that keeps each key by (site, vendor) and records every call. */
class VendorKeys implements ApiKeyStore {
  where: string | null = "保存在测试的钥匙串里";
  kept = new Map<string, string>();
  calls: string[] = [];
  load(site: string, vendor = VENDOR_ID_BEFORE_VENDORS): string | null {
    this.calls.push(`load ${vendor}`);
    return this.kept.get(`${site} ${vendor}`) ?? null;
  }
  save(site: string, key: string, vendor = VENDOR_ID_BEFORE_VENDORS): boolean {
    this.calls.push(`save ${vendor}`);
    this.kept.set(`${site} ${vendor}`, key);
    return true;
  }
  forget(site: string, vendor = VENDOR_ID_BEFORE_VENDORS): ForgetOutcome {
    this.calls.push(`forget ${vendor}`);
    return this.kept.delete(`${site} ${vendor}`) ? "deleted" : "absent";
  }
  forgotSince(): boolean {
    return false;
  }
}

class MemoryStore implements KeyStore {
  kept: StoredKey[] = [];
  canKeepPrivately = () => true;
  save(k: StoredKey): void {
    this.kept = [...this.kept.filter((x) => x.connectionId !== k.connectionId), k];
  }
  load(site: string): StoredKey[] {
    return this.kept.filter((k) => k.site === site);
  }
  forget(site: string, connectionId: string): void {
    this.kept = this.kept.filter((k) => !(k.site === site && k.connectionId === connectionId));
  }
}
const conn = (n: number) => `20000000-0000-4000-8000-00000000000${n}`;
const stored = (n: number, product?: string): StoredKey => ({ site: SITE, connectionId: conn(n), generation: 1, privateKey: newKey(), ...(product === undefined ? {} : { product }) });

/** `noTerminal`: the window's input is no terminal (a key cannot be asked for: `cannot_hide`, as `readHidden` answers it). */
function io(o: { products: readonly ProductRecord[]; env?: Record<string, string>; pasted?: Record<string, string>; connect?: MainIo["connect"]; noTerminal?: boolean }) {
  const printed: string[] = [];
  const asked: string[] = [];
  const keyAsked: string[] = [];
  const plans: WindowPlan[] = [];
  const store = new MemoryStore();
  const apiKeys = new VendorKeys();
  const value: MainIo = {
    print: (l) => printed.push(l),
    ask: async (q) => (asked.push(q), q.includes("配对码") ? "ABCD2345" : "书房电脑"),
    takeKeys: () => ({ ...(o.env ?? {}) }),
    askKey: async (q) => {
      keyAsked.push(q);
      if (o.noTerminal === true) return { kind: "cannot_hide" };
      const vendor = Object.keys(o.pasted ?? {}).find((name) => q.includes(name));
      return { kind: "typed", value: vendor === undefined ? "" : o.pasted![vendor]! };
    },
    store,
    apiKeys,
    platform: "win32",
    products: o.products,
    find: (p) => p.find(),
    connect: o.connect ?? (async (plan) => (plans.push(plan), 0)),
    pollEveryMs: 1,
  };
  return { value, printed, asked, keyAsked, plans, store, apiKeys };
}

// ───────── an in-memory site for connectForReal

class Link implements WsSocket {
  sent: Array<Record<string, any>> = [];
  writing = true;
  answerClose = true;
  closed = false;
  private onMsg: Array<(t: string) => void> = [];
  private onEnd: Array<(c: { code: number; clean: boolean }) => void> = [];
  send(text: string): boolean {
    if (this.closed) return false;
    this.sent.push(JSON.parse(text) as Record<string, any>);
    return true;
  }
  close(code = 1000): void {
    this.end(code, true);
  }
  drop(): void {
    this.end(1006, false);
  }
  stopReading(): void {}
  resumeReading(): void {}
  onMessage(fn: (t: string) => void): void {
    this.onMsg.push(fn);
  }
  onClose(fn: (c: { code: number; clean: boolean }) => void): void {
    this.onEnd.push(fn);
  }
  deliver(frame: Record<string, unknown>): void {
    for (const fn of this.onMsg) fn(JSON.stringify(frame));
  }
  end(code: number, clean: boolean): void {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.onEnd) fn({ code, clean });
  }
  get auth(): Record<string, any> | undefined {
    return this.sent.find((f) => f.type === "auth");
  }
}

let offers = 0;
const offerFrame = (o: { billing?: string; budgetUsd?: number } = {}) => {
  offers += 1;
  const n = String(offers).padStart(12, "0");
  return {
    type: "run.offer",
    offerId: `30000000-0000-4000-8000-${n}`,
    runId: `40000000-0000-4000-8000-${n}`,
    attempt: 1,
    generation: 1,
    deadline: new Date(Date.now() + 60_000).toISOString(),
    envelope: envelope(),
    mcp: mcp(),
    ...(o.billing === undefined ? {} : { billing: o.billing }),
    ...(o.budgetUsd === undefined ? {} : { budgetUsd: o.budgetUsd }),
  };
};

/** An in-memory site: every socket a window opens (`open`), each found by the connection that authenticated on it (`of`). */
function memorySite() {
  const links: Link[] = [];
  const open: OpenSocket = async (_url, protocol) => {
    assert.equal(protocol, SUBPROTOCOL);
    const l = new Link();
    links.push(l);
    return l;
  };
  /** Each socket opened so far greeted (`hello`): the window authenticates on it. */
  const hello = async (): Promise<void> => {
    await settle();
    for (const l of links) l.deliver({ type: "hello", nonce: "n", serverTime: new Date().toISOString(), minVersion: "1.2.0" });
    await settle();
  };
  const of = (connectionId: string): Link => {
    const l = links.find((x) => x.auth?.connectionId === connectionId);
    assert.ok(l, `a socket of ${connectionId}`);
    return l!;
  };
  /** Every connection ended (as by another window taking over). */
  const close = (): void => {
    for (const l of links) l.close(4409);
  };
  return { links, open, hello, of, close };
}
/** A run root of a test's own. */
function runRoot(): string {
  const root = join(tempDir("hy-products-"), "hy");
  dirs.push(root);
  return root;
}

/** A window run by `connectForReal` against in-memory sockets (`store`: the pairing keys it may forget — none when absent). */
async function window(plan: WindowPlan, apiKeys: ApiKeyStore = new VendorKeys(), store?: Pick<KeyStore, "forget" | "load">) {
  const s = memorySite();
  const printed: string[] = [];
  const done = connectForReal((l) => printed.push(l), store, runRoot(), apiKeys, s.open)(plan);
  await s.hello();
  /** Every connection ended: the window's own end. */
  const close = async (): Promise<number> => {
    s.close();
    return done;
  };
  return { links: s.links, printed, of: s.of, close, done };
}
/** `offer` on link `l`: accepted by the connector, then the site's `run.accepted` — the product starts. */
async function run(l: Link, offer: ReturnType<typeof offerFrame>): Promise<void> {
  l.deliver(offer);
  await settle();
  assert.ok(l.sent.some((f) => f.type === "run.accept" && f.offerId === offer.offerId), "accepted");
  l.deliver({ type: "run.accepted", offerId: offer.offerId, leaseUntil: new Date(Date.now() + 45_000).toISOString() });
  await settle();
}

// ───────── the records

describe("the products this connector knows", () => {
  it("Claude Code is the one record shipped: found on PATH, built as before, paid by Anthropic's key, `sonnet` unless --model, bounds and reports a key launch", () => {
    assert.deepEqual(PRODUCTS.map((p) => p.id), ["claude_code"]);
    assert.equal(CLAUDE_CODE.name, "Claude Code");
    assert.equal(CLAUDE_CODE.vendor, ANTHROPIC);
    assert.deepEqual(ANTHROPIC, { id: "anthropic", name: "Anthropic", envVar: "ANTHROPIC_API_KEY" });
    assert.equal(CLAUDE_CODE.model.safe, "sonnet");
    for (const ok of ["sonnet", "opus", "claude-sonnet-4-5", "claude-opus-4-1[1m]"]) assert.equal(CLAUDE_CODE.model.check(ok), true, ok);
    for (const bad of ["opus 4", "x".repeat(65), "", "sonnet;rm"]) assert.equal(CLAUDE_CODE.model.check(bad), false, bad);
    assert.equal(CLAUDE_CODE.boundsKeyLaunch, true);
    assert.deepEqual(VENDORS, [ANTHROPIC]);
    // The vendor whose key was kept before vendors IS Anthropic: its entry, payload and marker are unchanged (apikey.test.ts holds them).
    assert.equal(ANTHROPIC.id, VENDOR_ID_BEFORE_VENDORS);
    assert.equal(PRODUCT_BEFORE_PRODUCTS, CLAUDE_CODE.id);
  });

  it("keys per vendor in the protected store (§5): Anthropic's entry, payload and forget marker exactly as before; another vendor's beside it, never read as Anthropic's", () => {
    const digest = createHash("sha256").update(SITE).digest("hex").slice(0, 16);
    const kept: Record<string, string> = {};
    const accounts: string[] = [];
    const runner = (_cmd: string, args: string[], input?: string) => {
      const account = args.includes("-a") ? args[args.indexOf("-a") + 1]! : args.at(-1)!;
      if (input !== undefined) {
        const m = /-a (\S+) -w (\S+)/.exec(input)!;
        accounts.push(m[1]!);
        kept[m[1]!] = m[2]!;
        return { ok: true, stdout: "" };
      }
      if (args[0] === "delete-generic-password") return { ok: delete kept[account], stdout: "" };
      return kept[account] === undefined ? { ok: false, stdout: "" } : { ok: true, stdout: `${kept[account]}\n` };
    };
    const marks = tempDir("hy-marks-");
    dirs.push(marks);
    const store = new KeychainApiKeys("darwin", runner, marks);
    assert.equal(store.save(SITE, "sk-ant-A"), true);
    assert.equal(store.save(SITE, "sk-one-B", "fakevendorone"), true);
    assert.deepEqual(accounts, [`apikey-${digest}`, `apikey-fakevendorone-${digest}`]);
    // Anthropic's payload as before: the site and the key, nothing else.
    assert.deepEqual(JSON.parse(Buffer.from(kept[`apikey-${digest}`]!, "base64").toString("utf8")), { site: SITE, key: "sk-ant-A" });
    assert.deepEqual(JSON.parse(Buffer.from(kept[`apikey-fakevendorone-${digest}`]!, "base64").toString("utf8")), { site: SITE, vendor: "fakevendorone", key: "sk-one-B" });
    assert.equal(store.load(SITE), "sk-ant-A");
    assert.equal(store.load(SITE, "anthropic"), "sk-ant-A");
    assert.equal(store.load(SITE, "fakevendorone"), "sk-one-B");
    // A payload of one vendor is no key of another's.
    kept[`apikey-fakevendortwo-${digest}`] = kept[`apikey-fakevendorone-${digest}`]!;
    assert.equal(store.load(SITE, "fakevendortwo"), null);
    // (Review BLOCK 4) Nor of Anthropic's: under the entry kept before vendors, only a payload that carries NO vendor is read — another
    // vendor's displaced there, or one naming Anthropic itself, is no key; and the payload of then, put under another vendor's, neither.
    const anthropics = kept[`apikey-${digest}`]!;
    kept[`apikey-${digest}`] = kept[`apikey-fakevendorone-${digest}`]!;
    assert.equal(store.load(SITE), null);
    assert.equal(store.load(SITE, "anthropic"), null);
    kept[`apikey-${digest}`] = Buffer.from(JSON.stringify({ site: SITE, vendor: "anthropic", key: "sk-ant-named" }), "utf8").toString("base64");
    assert.equal(store.load(SITE), null);
    kept[`apikey-fakevendortwo-${digest}`] = anthropics;
    assert.equal(store.load(SITE, "fakevendortwo"), null);
    delete kept[`apikey-fakevendortwo-${digest}`];
    kept[`apikey-${digest}`] = anthropics;
    assert.equal(store.load(SITE), "sk-ant-A");
    const before = Date.now();
    assert.equal(store.forget(SITE, "fakevendorone"), "deleted");
    assert.equal(store.load(SITE), "sk-ant-A", "forgetting one vendor's leaves Anthropic's");
    assert.deepEqual(readdirSync(marks), [`haiyo-connect-forgot-apikey-fakevendorone-${digest}`]);
    assert.equal(store.forgotSince(SITE, before, "fakevendorone"), true);
    assert.equal(store.forgotSince(SITE, before), false);
    store.forget(SITE);
    assert.deepEqual(readdirSync(marks).sort(), [`haiyo-connect-forgot-apikey-${digest}`, `haiyo-connect-forgot-apikey-fakevendorone-${digest}`].sort());
  });

  it("main.ts names no product and no vendor: it reads the list", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "src", "main.ts"), "utf8");
    assert.doesNotMatch(source, /claude|anthropic/i);
  });

  it("every supported vendor's key variable is taken out of the environment at once, in any spelling; what each held, by vendor", () => {
    const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "sk-a", fake_one_api_key: "sk-1", FAKE_TWO_API_KEY: "  ", OTHER: "x" };
    assert.deepEqual(takeApiKeys([ANTHROPIC, V1, V2], env), { anthropic: "sk-a", fakevendorone: "sk-1" });
    assert.deepEqual(env, { OTHER: "x" });
  });
});

// ───────── stored pairings

describe("a stored pairing's product (§2, §3)", () => {
  const entry = (site: string) => `key-${createHash("sha256").update(site).digest("hex").slice(0, 16)}`;
  const der = (k = newKey()) => k.export({ format: "der", type: "pkcs8" }).toString("base64");
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o), "utf8").toString("base64");

  it("both formats kept before products read as Claude Code: the one-key shape and the list of keys — every key of it", () => {
    for (const [shape, expected] of [
      [{ site: SITE, connectionId: conn(1), generation: 2, key: der() }, [[conn(1), 2, "claude_code"]]],
      [
        { site: SITE, keys: [{ connectionId: conn(1), generation: 2, key: der() }, { connectionId: conn(2), generation: 1, key: der() }] },
        [
          [conn(1), 2, "claude_code"],
          [conn(2), 1, "claude_code"],
        ],
      ],
    ] as const) {
      const dir = tempDir("hy-keys-");
      dirs.push(dir);
      writeFileSync(join(dir, entry(SITE)), b64(shape));
      const loaded = new FileKeyStore(dir, { platform: "linux" }).load(SITE);
      assert.deepEqual(
        loaded.map((k) => [k.connectionId, k.generation, k.product]),
        expected,
      );
    }
  });

  it("kept with the pairing: saved and read back as bound; an earlier key saved again keeps reading as Claude Code; a key saved naming none is Claude Code's", () => {
    const dir = tempDir("hy-keys-");
    dirs.push(dir);
    writeFileSync(join(dir, entry(SITE)), b64({ site: SITE, connectionId: conn(1), generation: 1, key: der() }));
    const store = new FileKeyStore(dir, { platform: "linux" });
    store.save(stored(2, "fake_two"));
    store.save(stored(3));
    assert.deepEqual(store.load(SITE).map((k) => [k.connectionId, k.product]), [
      [conn(1), "claude_code"],
      [conn(2), "fake_two"],
      [conn(3), "claude_code"],
    ]);
    // What an older connector reads of it: the same three keys (it passes the product by).
    const raw = JSON.parse(Buffer.from(readFileSync(join(dir, entry(SITE)), "utf8"), "base64").toString("utf8")) as { keys: Array<Record<string, unknown>> };
    assert.deepEqual(raw.keys.map((k) => Object.keys(k).sort()), Array(3).fill(["connectionId", "generation", "key", "product"]));
  });
});

// ───────── pairing: the product the site bound

/** A site whose claim answers every code and whose status answers `state`. */
async function site(state: Record<string, unknown>) {
  const claims: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/connector/pair") {
        const b = JSON.parse(body) as Record<string, string>;
        claims.push(b);
        return void res.end(JSON.stringify({ check: pairingCheck(b.code!, b.publicKey!) }));
      }
      res.end(JSON.stringify(state));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, claims, close: () => server.close() };
}

describe("pairing binds the product (§2)", () => {
  it("claims only the products found here; keeps the product the site confirmed with the pairing and serves it alone", async () => {
    const one = fakeRecord("fake_one", V1);
    const two = fakeRecord("fake_two", V2, { installed: false });
    const s = await site({ state: "confirmed", connectionId: conn(1), generation: 1, product: "fake_one" });
    const t = io({ products: [one.record, two.record] });
    assert.equal(await main(["--site", s.origin, "--pair"], t.value), 0);
    s.close();
    assert.deepEqual(s.claims[0]!.products, ["fake_one"]);
    assert.deepEqual(t.store.kept.map((k) => [k.connectionId, k.product]), [[conn(1), "fake_one"]]);
    assert.deepEqual(t.plans.at(-1)!.served.map((x) => [x.record.id, x.model]), [["fake_one", "fakeone-safe"]]);
  });

  it("a site from before products names none: Claude Code, kept as such", async () => {
    const s = await site({ state: "confirmed", connectionId: conn(1), generation: 1 });
    const claude = { ...CLAUDE_CODE, find: () => ({ command: "C:\\fake\\claude.exe", args: [] }) };
    const t = io({ products: [claude] });
    assert.equal(await main(["--site", s.origin, "--pair"], t.value), 0);
    s.close();
    assert.equal(t.store.kept[0]!.product, "claude_code");
    // The protocol reports what the site said, nothing more.
    const said = await site({ state: "confirmed", connectionId: conn(2), generation: 3, product: "fake_one" });
    assert.deepEqual(await waitForConfirmation(said.origin, "ABCD2345", newKey(), { everyMs: 1 }), { state: "confirmed", connectionId: conn(2), generation: 3, product: "fake_one" });
    said.close();
  });

  it("a product the site bound that this computer did not claim: nothing kept, nothing connected, said", async () => {
    const one = fakeRecord("fake_one", V1);
    const two = fakeRecord("fake_two", V2, { installed: false });
    for (const product of ["fake_two", "no_such_product"]) {
      const s = await site({ state: "confirmed", connectionId: conn(1), generation: 1, product });
      const t = io({ products: [one.record, two.record] });
      assert.equal(await main(["--site", s.origin, "--pair"], t.value), 1);
      s.close();
      assert.deepEqual(t.store.kept, []);
      assert.equal(t.plans.length, 0);
      assert.match(t.printed.at(-1)!, /AI 产品/);
    }
  });

  it("a product the site names that is no name (present, not a string): refused before anything is kept — never read as the product from before", async () => {
    const claude = { ...CLAUDE_CODE, find: () => ({ command: "C:\\fake\\claude.exe", args: [] }) };
    for (const product of [null, 7, { id: "claude_code" }, ["claude_code"]]) {
      const s = await site({ state: "confirmed", connectionId: conn(1), generation: 1, product });
      const t = io({ products: [claude] });
      assert.equal(await main(["--site", s.origin, "--pair"], t.value), 1);
      s.close();
      assert.deepEqual(t.store.kept, [], JSON.stringify(product));
      assert.equal(t.plans.length, 0);
      assert.match(t.printed.at(-1)!, /AI 产品/);
    }
    // The protocol: a product present and no name is reported as none this computer has (""), never as absent.
    const said = await site({ state: "confirmed", connectionId: conn(2), generation: 3, product: 7 });
    assert.deepEqual(await waitForConfirmation(said.origin, "ABCD2345", newKey(), { everyMs: 1 }), { state: "confirmed", connectionId: conn(2), generation: 3, product: "" });
    said.close();
  });

  it("starts when at least one product it knows is here; none: said, nothing asked", async () => {
    const t = io({ products: [fakeRecord("fake_one", V1, { installed: false }).record, fakeRecord("fake_two", V2, { installed: false }).record] });
    assert.equal(await main(["--site", SITE, "--pair"], t.value), 1);
    assert.equal(t.asked.length, 0);
    assert.match(t.printed.at(-1)!, /假产品-fake_one、假产品-fake_two/);
  });
});

// ───────── a window's products, models and keys

describe("a window of several products", () => {
  it("serves each stored pairing with its own product; one of a product this version does not know is not connected, and said", async () => {
    const one = fakeRecord("fake_one", V1);
    const two = fakeRecord("fake_two", V2);
    const t = io({ products: [one.record, two.record] });
    t.store.save(stored(1, "fake_one"));
    t.store.save(stored(2, "fake_two"));
    t.store.save(stored(3, "fake_one"));
    t.store.save(stored(4, "from_the_future"));
    assert.equal(await main(["--site", SITE], t.value), 0);
    const plan = t.plans.at(-1)!;
    assert.deepEqual(plan.keys.map((k) => k.connectionId), [conn(1), conn(2), conn(3)]);
    assert.deepEqual(plan.served.map((s) => [s.record.id, s.model]), [["fake_one", "fakeone-safe"], ["fake_two", "faketwo-safe"]]);
    assert.ok(t.printed.some((l) => /不认识/.test(l)));
    // Only pairings of a product it does not know: nothing connected.
    const lone = io({ products: [one.record] });
    lone.store.save(stored(5, "fake_two"));
    assert.equal(await main(["--site", SITE], lone.value), 1);
    assert.equal(lone.plans.length, 0);
  });

  it("--model (§8): applied to a window of one product (several Agents of it), checked by that product's record; with two products refused before connecting, with the reason", async () => {
    const one = fakeRecord("fake_one", V1);
    const two = fakeRecord("fake_two", V2, { model: /^two-[0-9]+$/ });
    const single = io({ products: [one.record, two.record] });
    single.store.save(stored(1, "fake_two"));
    single.store.save(stored(2, "fake_two"));
    assert.equal(await main(["--site", SITE, "--model", "two-7"], single.value), 0);
    assert.deepEqual(single.plans.at(-1)!.served.map((s) => s.model), ["two-7"]);
    // A name another product takes but this one does not: refused by this one's record, nothing connected.
    assert.equal(await main(["--site", SITE, "--model", "one-x"], single.value), 2);
    assert.equal(single.plans.length, 1);
    assert.match(single.printed.at(-1)!, /two-safe|faketwo-safe/);
    const mixed = io({ products: [one.record, two.record] });
    mixed.store.save(stored(1, "fake_one"));
    mixed.store.save(stored(2, "fake_two"));
    assert.equal(await main(["--site", SITE, "--model", "two-7"], mixed.value), 2);
    assert.equal(mixed.plans.length, 0);
    assert.match(mixed.printed.at(-1)!, /不是同一个 AI 产品/);
    // Without it, each its own safe default.
    assert.equal(await main(["--site", SITE], mixed.value), 0);
    assert.deepEqual(mixed.plans.at(-1)!.served.map((s) => s.model), ["fakeone-safe", "faketwo-safe"]);
  });

  it("keys per vendor (§5): each vendor of the window's products held — its variable, else asked by its own name; one per vendor, never another's", async () => {
    const one = fakeRecord("fake_one", V1);
    const two = fakeRecord("fake_two", V2);
    const none = fakeRecord("fake_free", null);
    const t = io({ products: [one.record, two.record, none.record], env: { fakevendorone: "sk-one-env" }, pasted: { 假厂商二: "sk-two-typed" } });
    t.store.save(stored(1, "fake_one"));
    t.store.save(stored(2, "fake_two"));
    t.store.save(stored(3, "fake_free"));
    assert.equal(await main(["--site", SITE, "--key"], t.value), 0);
    assert.deepEqual(t.keyAsked.length, 1);
    assert.match(t.keyAsked[0]!, /假厂商二 API key/);
    assert.deepEqual(t.plans.at(-1)!.held, { fakevendorone: { key: "sk-one-env", from: "env" }, fakevendortwo: { key: "sk-two-typed", from: "typed" } });
    assert.ok(t.printed.some((l) => l.includes("FAKE_ONE_API_KEY")));
    for (const l of [...t.printed, ...t.keyAsked]) assert.ok(!l.includes("sk-one-env") && !l.includes("sk-two-typed"));
  });

  it("--forget-key forgets every vendor's key this connector knows, and nothing else", async () => {
    const t = io({ products: [fakeRecord("fake_one", V1).record, fakeRecord("fake_two", V2).record] });
    t.apiKeys.kept.set(`${SITE} fakevendortwo`, "sk-two");
    assert.equal(await main(["--site", SITE, "--forget-key"], t.value), 0);
    assert.deepEqual(t.apiKeys.calls, ["forget fakevendorone", "forget fakevendortwo"]);
    assert.equal(t.apiKeys.kept.size, 0);
    assert.match(t.printed.at(-1)!, /已删除/);
    assert.equal(t.plans.length, 0);
  });
});

// ───────── the window running (connectForReal against an in-memory site)

describe("the window (connectForReal): one instance per product, keys to their own, the product checked at ready", () => {
  it("two products on one computer each launch their own: ONE instance of each, shared by its connections; each built with its own vendor's key alone; the 'has a key' capability per connection", async () => {
    const one = fakeRecord("fake_one", V1);
    const two = fakeRecord("fake_two", V2);
    const w = await window({
      site: SITE,
      keys: [stored(1, "fake_one"), stored(2, "fake_two"), stored(3, "fake_one")],
      served: [
        { record: one.record, binary: { command: "one", args: [] }, model: "one-1" },
        { record: two.record, binary: { command: "two", args: [] }, model: "two-1" },
      ],
      held: { fakevendorone: { key: "sk-ONE", from: "env" } },
    });
    assert.equal(one.built.length, 1, "one instance of fake_one for its two connections");
    assert.equal(two.built.length, 1);
    assert.equal(one.built[0]!.opts.apiKey, "sk-ONE");
    assert.equal(two.built[0]!.opts.apiKey, null, "another vendor's key never reaches it");
    assert.deepEqual([one.built[0]!.opts.model, two.built[0]!.opts.model], ["one-1", "two-1"]);
    // The capability each connection declares: its own product's vendor's key; and that it understands products (§3).
    assert.deepEqual(w.of(conn(1)).auth!.capabilities, { slots: 2, sessions: false, key: true, products: true });
    assert.deepEqual(w.of(conn(2)).auth!.capabilities, { slots: 2, sessions: false, key: false, products: true });
    assert.deepEqual(w.of(conn(3)).auth!.capabilities, { slots: 2, sessions: false, key: true, products: true });
    for (const [c, product] of [[1, "fake_one"], [2, "fake_two"], [3, "fake_one"]] as const) w.of(conn(c)).deliver({ type: "ready", socketSeq: 1, product, agents: [] });
    await settle();
    await run(w.of(conn(1)), offerFrame());
    await run(w.of(conn(2)), offerFrame());
    await run(w.of(conn(3)), offerFrame({ billing: "key", budgetUsd: 0.5 }));
    assert.equal(one.built[0]!.starts.length, 2, "both fake_one connections launch fake_one");
    assert.equal(two.built[0]!.starts.length, 1);
    const result = (c: number) => w.of(conn(c)).sent.find((f) => f.type === "run.result");
    assert.deepEqual([result(1)?.text, result(2)?.text, result(3)?.text], ["answer of fake_one", "answer of fake_two", "answer of fake_one"]);
    // A key run on fake_two's connection: its window holds no key of fake_two's vendor — never accepted.
    const keyRun = offerFrame({ billing: "key", budgetUsd: 0.5 });
    w.of(conn(2)).deliver(keyRun);
    await settle();
    assert.ok(!w.of(conn(2)).sent.some((f) => f.type === "run.accept" && f.offerId === keyRun.offerId));
    assert.equal(await w.close(), 1);
  });

  it("a key reaches only its vendor's product: the typed key of one vendor is remembered by that vendor's answer alone", async () => {
    const one = fakeRecord("fake_one", V1);
    const two = fakeRecord("fake_two", V2);
    const keys = new VendorKeys();
    const w = await window(
      {
        site: SITE,
        keys: [stored(1, "fake_one"), stored(2, "fake_two")],
        served: [
          { record: one.record, binary: { command: "one", args: [] }, model: "one-1" },
          { record: two.record, binary: { command: "two", args: [] }, model: "two-1" },
        ],
        held: { fakevendorone: { key: "sk-ONE-typed", from: "typed" }, fakevendortwo: { key: "sk-TWO-typed", from: "typed" } },
      },
      keys,
    );
    assert.deepEqual([one.built[0]!.opts.apiKey, two.built[0]!.opts.apiKey], ["sk-ONE-typed", "sk-TWO-typed"]);
    for (const [c, product] of [[1, "fake_one"], [2, "fake_two"]] as const) w.of(conn(c)).deliver({ type: "ready", socketSeq: 1, product, agents: [] });
    await settle();
    // An answer on fake_two's key: fake_two's vendor's key is remembered — nothing of fake_one's.
    await run(w.of(conn(2)), offerFrame({ billing: "key", budgetUsd: 0.5 }));
    assert.deepEqual([...keys.kept.entries()], [[`${SITE} fakevendortwo`, "sk-TWO-typed"]]);
    for (const l of w.printed) assert.ok(!l.includes("sk-ONE-typed") && !l.includes("sk-TWO-typed"));
    assert.equal(await w.close(), 1);
  });

  it("a missing product stops only its own: its runs end `product_missing` at once (nothing launched, cost 0), said once; the other product's run is answered", async () => {
    const one = fakeRecord("fake_one", V1);
    const two = fakeRecord("fake_two", V2);
    const w = await window({
      site: SITE,
      keys: [stored(1, "fake_one"), stored(2, "fake_two")],
      served: [
        { record: one.record, binary: { command: "one", args: [] }, model: "one-1" },
        { record: two.record, binary: null, model: "two-1" },
      ],
      held: {},
    });
    assert.equal(two.built.length, 0, "nothing of it is built");
    assert.deepEqual(
      w.printed.filter((l) => l.includes("没有找到")),
      [ON_LINE.productMissing("假产品-fake_two")],
    );
    for (const [c, product] of [[1, "fake_one"], [2, "fake_two"]] as const) w.of(conn(c)).deliver({ type: "ready", socketSeq: 1, product, agents: [] });
    await settle();
    await run(w.of(conn(2)), offerFrame());
    await run(w.of(conn(1)), offerFrame());
    assert.deepEqual(
      w.of(conn(2)).sent.filter((f) => f.type === "run.failed").map((f) => [f.code, f.costUsd]),
      [["product_missing", 0]],
    );
    assert.equal(w.of(conn(1)).sent.find((f) => f.type === "run.result")?.text, "answer of fake_one");
    assert.equal(await w.close(), 1);
  });

  it("(review BLOCK 5) through the real start — keys collected, `--key` in no terminal: a pairing of a product not here asks no key, reads none, stops nothing; the product here answers on its remembered key, the other's runs end `product_missing`", async () => {
    const one = fakeRecord("fake_one", V1);
    const two = fakeRecord("fake_two", V2, { installed: false });
    const t = io({ products: [one.record, two.record], noTerminal: true });
    t.store.save(stored(1, "fake_one"));
    t.store.save(stored(2, "fake_two"));
    t.apiKeys.kept.set(`${SITE} fakevendorone`, "sk-one-remembered");
    const s = memorySite();
    const printed: string[] = [];
    t.value.connect = (plan) => connectForReal((l) => printed.push(l), t.store, runRoot(), t.apiKeys, s.open)(plan);
    const ended = main(["--site", SITE, "--key"], t.value);
    await s.hello();
    // Nothing asked, and only the vendor of the product here read: the missing one's prompt would have stopped the window (no terminal).
    assert.deepEqual(t.keyAsked, []);
    assert.deepEqual(t.apiKeys.calls, ["load fakevendorone"]);
    assert.equal(s.links.length, 2, "both pairings connected");
    assert.deepEqual(printed.filter((l) => l.includes("没有找到")), [ON_LINE.productMissing("假产品-fake_two")]);
    assert.equal(one.built[0]!.opts.apiKey, "sk-one-remembered");
    for (const [c, product] of [[1, "fake_one"], [2, "fake_two"]] as const) s.of(conn(c)).deliver({ type: "ready", socketSeq: 1, product, agents: [] });
    await settle();
    await run(s.of(conn(1)), offerFrame({ billing: "key", budgetUsd: 0.5 }));
    await run(s.of(conn(2)), offerFrame());
    assert.equal(s.of(conn(1)).sent.find((f) => f.type === "run.result")?.text, "answer of fake_one");
    assert.deepEqual(
      s.of(conn(2)).sent.filter((f) => f.type === "run.failed").map((f) => [f.code, f.costUsd]),
      [["product_missing", 0]],
    );
    for (const l of [...t.printed, ...printed]) assert.ok(!l.includes("sk-one-remembered"));
    s.close();
    assert.equal(await ended, 1);
    // Taken over, not revoked: both pairings kept.
    assert.deepEqual(t.store.kept.map((k) => k.connectionId), [conn(1), conn(2)]);
  });

  it("a `ready` naming another product stops that connection before anything is accepted — an offer that came first included; the key is kept; the others work", async () => {
    const one = fakeRecord("fake_one", V1);
    const two = fakeRecord("fake_two", V2);
    /** The pairing keys the window may forget (a revoked connection's): every forget recorded. */
    const store = new MemoryStore();
    store.save(stored(1, "fake_one"));
    store.save(stored(2, "fake_two"));
    const forgets: string[] = [];
    const recording = { load: (site: string) => store.load(site), forget: (site: string, id: string) => (forgets.push(id), store.forget(site, id)) };
    const w = await window(
      {
        site: SITE,
        keys: store.kept,
        served: [
          { record: one.record, binary: { command: "one", args: [] }, model: "one-1" },
          { record: two.record, binary: { command: "two", args: [] }, model: "two-1" },
        ],
        held: {},
      },
      new VendorKeys(),
      recording,
    );
    const early = offerFrame();
    w.of(conn(1)).deliver(early);
    await settle();
    assert.ok(!w.of(conn(1)).sent.some((f) => f.type === "run.accept"), "not before its ready");
    w.of(conn(1)).deliver({ type: "ready", socketSeq: 1, product: "fake_two", agents: [] });
    w.of(conn(2)).deliver({ type: "ready", socketSeq: 1, product: "fake_two", agents: [] });
    await settle();
    assert.ok(!w.of(conn(1)).sent.some((f) => f.type === "run.accept"), "the offer that came first was never accepted");
    assert.equal(w.of(conn(1)).closed, true, "the socket is dropped");
    assert.equal(one.built[0]!.starts.length, 0, "nothing launched");
    assert.ok(w.printed.includes(ON_LINE.productMismatch));
    await run(w.of(conn(2)), offerFrame());
    assert.equal(two.built[0]!.starts.length, 1, "the other connection works");
    // The mismatched connection's key is kept: the owner pairs again; nothing of this computer's pairings is forgotten.
    assert.deepEqual(forgets, []);
    assert.equal(await w.close(), 1);
    assert.deepEqual(forgets, []);
    assert.deepEqual(store.kept.map((k) => k.connectionId), [conn(1), conn(2)]);
  });

  it("a `ready` naming the paired product accepts what came before it, in order; a site from before products (no product) is Claude Code", async () => {
    const claude = fakeRecord("claude_code", V1);
    const w = await window({
      site: SITE,
      keys: [stored(1), stored(2)],
      served: [{ record: claude.record, binary: { command: "c", args: [] }, model: "c-1" }],
      held: {},
    });
    const first = offerFrame();
    const second = offerFrame();
    w.of(conn(1)).deliver(first);
    w.of(conn(1)).deliver(second);
    await settle();
    assert.ok(!w.of(conn(1)).sent.some((f) => f.type === "run.accept"), "not before its ready");
    w.of(conn(1)).deliver({ type: "ready", socketSeq: 1, agents: [] });
    await settle();
    assert.deepEqual(
      w.of(conn(1)).sent.filter((f) => f.type === "run.accept").map((f) => f.offerId),
      [first.offerId, second.offerId],
      "both accepted once ready named it, in the order they came",
    );
    w.of(conn(2)).deliver({ type: "ready", socketSeq: 1, product: "claude_code", agents: [] });
    await settle();
    await run(w.of(conn(2)), offerFrame());
    assert.equal(claude.built.length, 1);
    assert.equal(await w.close(), 1);
  });

  it("an offer held before `ready` that the site cancels or calls stale meanwhile is dropped from the queue: never accepted afterwards", async () => {
    const claude = fakeRecord("claude_code", V1);
    const w = await window({ site: SITE, keys: [stored(1)], served: [{ record: claude.record, binary: { command: "c", args: [] }, model: "c-1" }], held: {} });
    const kept = offerFrame();
    const cancelled = offerFrame();
    const stale = offerFrame();
    const staleByAck = offerFrame();
    for (const f of [kept, cancelled, stale, staleByAck]) w.of(conn(1)).deliver(f);
    await settle();
    w.of(conn(1)).deliver({ type: "run.cancel", offerId: cancelled.offerId, reason: "owner" });
    w.of(conn(1)).deliver({ type: "run.stale", offerId: stale.offerId });
    w.of(conn(1)).deliver({ type: "heartbeat.ack", stale: [staleByAck.offerId], runs: [] });
    await settle();
    w.of(conn(1)).deliver({ type: "ready", socketSeq: 1, product: "claude_code", agents: [] });
    await settle();
    assert.deepEqual(
      w.of(conn(1)).sent.filter((f) => f.type === "run.accept").map((f) => f.offerId),
      [kept.offerId],
    );
    assert.equal(await w.close(), 1);
  });

  it("(§6) a product that cannot bound a key launch never takes a key offer with a budget (others' words on the owner's key); the owner's own key run it does", async () => {
    const blind = fakeRecord("fake_blind", V1, { bounds: false });
    const w = await window({
      site: SITE,
      keys: [stored(1, "fake_blind")],
      served: [{ record: blind.record, binary: { command: "b", args: [] }, model: "b-1" }],
      held: { fakevendorone: { key: "sk-ONE", from: "env" } },
    });
    w.of(conn(1)).deliver({ type: "ready", socketSeq: 1, product: "fake_blind", agents: [] });
    await settle();
    const strangers = offerFrame({ billing: "key", budgetUsd: 0.4 });
    w.of(conn(1)).deliver(strangers);
    await settle();
    assert.ok(!w.of(conn(1)).sent.some((f) => f.type === "run.accept" && f.offerId === strangers.offerId));
    await run(w.of(conn(1)), offerFrame({ billing: "key" }));
    assert.equal(blind.built[0]!.starts.length, 1);
    assert.equal(await w.close(), 1);
  });
});

describe("an old connector against the new site's `ready`", () => {
  it("a client that knows no products reads the product it is told and works as before", async () => {
    const links: Link[] = [];
    const starts: RunInput[] = [];
    const client = new ConnectorClient({
      url: "ws://site.test/api/connector/ws",
      key: { connectionId: conn(1), generation: 1, privateKey: generateKeyPairSync("ed25519").privateKey },
      product: { start: (r) => (starts.push(r), { done: new Promise<RunEnd>(() => {}), kill: () => {} }) },
      version: "1.3.0",
      open: async () => {
        const l = new Link();
        links.push(l);
        return l;
      },
    });
    await client.start();
    links[0]!.deliver({ type: "hello", nonce: "n", serverTime: new Date().toISOString() });
    links[0]!.deliver({ type: "ready", socketSeq: 1, product: "codex", agents: [] });
    await settle();
    await run(links[0]!, offerFrame());
    assert.equal(starts.length, 1);
    client.stop();
  });
});
