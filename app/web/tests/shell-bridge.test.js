// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://app.invalid/"}
// The page's one client of the iOS shell's bridge (src/shell/bridge.js). The shell's README, "Bridge", is the contract.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HELLO, PICK_HELLO, installShell, jpegBase64 } from "./shell-fake.js";

let bridge;
beforeEach(async () => {
  vi.resetModules();
  bridge = await import("../src/shell/bridge.js");
});
afterEach(() => {
  bridge.stopShell();
  delete window.webkit;
  vi.useRealTimers();
});

describe("in an ordinary browser", () => {
  it("is not a shell, says nothing, listens to nothing and leaves nothing behind", async () => {
    const before = Object.keys(window).sort();
    const add = vi.spyOn(window, "addEventListener");
    expect(bridge.inShell()).toBe(false);
    await expect(bridge.startShell()).resolves.toBeNull();
    await expect(bridge.hello()).resolves.toBeNull();
    expect(add.mock.calls.filter(([type]) => String(type).startsWith("haiyo:"))).toEqual([]);
    expect(Object.keys(window).sort()).toEqual(before);
  });

  it("a request fails with a plain code, never a thrown error from the page's globals", async () => {
    await expect(bridge.request("badge.set", { n: 0 })).rejects.toMatchObject({ code: "unavailable" });
  });

  it("another handler under window.webkit (not Haiyo's) is not a shell either", async () => {
    window.webkit = { messageHandlers: { other: { postMessage() {} } } };
    expect(bridge.inShell()).toBe(false);
    await expect(bridge.startShell()).resolves.toBeNull();
    window.webkit = {};
    expect(bridge.inShell()).toBe(false);
    window.webkit = { messageHandlers: { haiyo: {} } };
    expect(bridge.inShell()).toBe(false);
  });
});

describe("hello", () => {
  it("is sent once per page load and lists exactly the events this build handles (not layout)", async () => {
    const shell = installShell();
    const [a, b] = await Promise.all([bridge.startShell(), bridge.hello()]);
    await bridge.hello();
    expect(shell.named("hello")).toHaveLength(1);
    expect(shell.named("hello")[0]).toEqual({ name: "hello", args: { events: ["pause", "resume", "open"] } });
    expect(shell.named("hello")[0].args.events).not.toContain("layout");
    expect(a).toEqual(HELLO);
    expect(b).toEqual(HELLO);
  });

  it("the events it lists are the ones that can be subscribed to", () => {
    expect(bridge.HANDLED_EVENTS).toEqual(["pause", "resume", "open"]);
    expect(() => bridge.on("layout", () => {})).toThrow();
  });

  it("a reply of a later bridge version is a shell too (later versions only add); version 0 or none is not", async () => {
    installShell({ hello: { ...HELLO, bridge: 2 } });
    await expect(bridge.startShell()).resolves.toMatchObject({ bridge: 2 });
    bridge.stopShell();
    installShell({ hello: { ...HELLO, bridge: 0 } });
    await expect(bridge.startShell()).resolves.toBeNull();
  });

  it("a fresh hello (refreshHello) asks the shell again, tells the watchers, and a failed one keeps what was known", async () => {
    const shell = installShell();
    await bridge.startShell();
    const heard = vi.fn();
    bridge.watchHello(heard);
    shell.replies.hello = { ...HELLO, push: "denied" };
    await expect(bridge.refreshHello()).resolves.toMatchObject({ push: "denied" });
    expect(heard).toHaveBeenCalledWith(expect.objectContaining({ push: "denied" }));
    await expect(bridge.hello()).resolves.toMatchObject({ push: "denied" });
    shell.replies.hello = () => Promise.reject("forbidden");
    await expect(bridge.refreshHello()).resolves.toBeNull();
    await expect(bridge.hello()).resolves.toMatchObject({ push: "denied" });
    expect(shell.named("hello")).toHaveLength(3);
  });

  it("a hello that times out ends as null; its answer, should it still come, is published like a fresh one (watchHello, then hello()); never over a newer one", async () => {
    vi.useFakeTimers();
    let answer;
    const shell = installShell({ hello: () => new Promise((done) => (answer = done)) });
    const heard = vi.fn();
    bridge.watchHello(heard);
    const first = bridge.startShell();
    await vi.advanceTimersByTimeAsync(bridge.TIMEOUT_MS.hello);
    await expect(first).resolves.toBeNull();
    expect(heard).not.toHaveBeenCalled();
    answer({ ...HELLO, build: "4" });
    await vi.advanceTimersByTimeAsync(0);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(heard).toHaveBeenCalledWith(expect.objectContaining({ build: "4" }));
    await expect(bridge.hello()).resolves.toMatchObject({ build: "4" });
    expect(shell.named("hello")).toHaveLength(1);
    // A late answer older than a refresh that has answered does not replace it.
    let stale;
    shell.replies.hello = () => new Promise((done) => (stale = done));
    const timedOut = bridge.refreshHello();
    await vi.advanceTimersByTimeAsync(bridge.TIMEOUT_MS.hello);
    await expect(timedOut).resolves.toBeNull();
    shell.replies.hello = { ...HELLO, push: "denied" };
    await expect(bridge.refreshHello()).resolves.toMatchObject({ push: "denied" });
    stale({ ...HELLO, push: "granted" });
    await vi.advanceTimersByTimeAsync(0);
    await expect(bridge.hello()).resolves.toMatchObject({ push: "denied" });
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it("a hello the shell refuses ends as null, once, and is not asked again", async () => {
    const shell = installShell({ hello: () => Promise.reject(new Error("forbidden")) });
    await expect(bridge.startShell()).resolves.toBeNull();
    await expect(bridge.hello()).resolves.toBeNull();
    expect(shell.named("hello")).toHaveLength(1);
  });

  it("a page restored from the back/forward cache sends it again on pageshow", async () => {
    const shell = installShell();
    await bridge.startShell();
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
    expect(shell.named("hello")).toHaveLength(1);
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await bridge.hello();
    expect(shell.named("hello")).toHaveLength(2);
  });
});

describe("request", () => {
  it("sends { name, args } and gives the reply", async () => {
    const shell = installShell({ badge: { ok: false } });
    await expect(bridge.request("badge.set", { n: 3 })).resolves.toEqual({ ok: false });
    expect(shell.calls[0]).toEqual({ name: "badge.set", args: { n: 3 } });
  });

  it("a refusal of the shell (forbidden, malformed, unknown) rejects with that code", async () => {
    installShell({ badge: () => Promise.reject("forbidden") });
    await expect(bridge.request("badge.set", { n: 1 })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("push.register has no time limit while the system's question may be open, and a limit can be passed", async () => {
    vi.useFakeTimers();
    installShell({ register: () => new Promise(() => {}), badge: () => new Promise(() => {}) });
    let ended = false;
    bridge.request("push.register", {}).catch(() => (ended = true));
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(ended).toBe(false);
    const short = bridge.request("badge.set", { n: 0 }, { timeoutMs: 1000 }).catch((e) => e.code);
    await vi.advanceTimersByTimeAsync(1001);
    await expect(short).resolves.toBe("timeout");
  });

  it("an answer that does not come ends as timeout", async () => {
    vi.useFakeTimers();
    installShell({ badge: () => new Promise(() => {}), register: () => new Promise(() => {}) });
    const quick = bridge.request("badge.set", { n: 1 }).catch((e) => e.code);
    await vi.advanceTimersByTimeAsync(bridge.TIMEOUT_MS.default + 1);
    await expect(quick).resolves.toBe("timeout");
  });
});

describe("shellOffers", () => {
  it("is false in a browser", async () => {
    await bridge.startShell();
    expect(bridge.shellOffers("photo.pick")).toBe(false);
  });

  it("is true once a hello lists the call in `calls`; false before it has answered", async () => {
    installShell({ hello: PICK_HELLO });
    expect(bridge.shellOffers("photo.pick")).toBe(false);
    await bridge.startShell();
    expect(bridge.shellOffers("photo.pick")).toBe(true);
    expect(bridge.shellOffers("photo.save")).toBe(false);
  });

  it("an older shell's hello (no `calls`), `calls` without the name, or `calls` that is no array of strings: not offered", async () => {
    for (const reply of [HELLO, { ...HELLO, calls: ["badge.set"] }, { ...HELLO, calls: "photo.pick" }, { ...HELLO, calls: [["photo.pick"]] }, { ...HELLO, calls: null }]) {
      bridge.stopShell();
      installShell({ hello: reply });
      await bridge.startShell();
      expect(bridge.shellOffers("photo.pick")).toBe(false);
    }
  });

  it("`calls` with an entry that is not a string is malformed: nothing in it is believed, the name included", async () => {
    for (const calls of [["photo.pick", null], [7, "photo.pick"], ["photo.pick", { name: "x" }], ["photo.pick", undefined]]) {
      bridge.stopShell();
      installShell({ hello: { ...HELLO, calls } });
      await bridge.startShell();
      expect(bridge.shellOffers("photo.pick")).toBe(false);
    }
  });

  it("an invalid hello that lists it is not believed", async () => {
    installShell({ hello: { ...PICK_HELLO, bridge: 0 } });
    await bridge.startShell();
    expect(bridge.shellOffers("photo.pick")).toBe(false);
  });

  it("a hello that answers after its request timed out is used; a refresh replaces it; a failed refresh keeps it", async () => {
    vi.useFakeTimers();
    let answer;
    const shell = installShell({ hello: () => new Promise((done) => (answer = done)) });
    const first = bridge.startShell();
    await vi.advanceTimersByTimeAsync(bridge.TIMEOUT_MS.hello);
    await expect(first).resolves.toBeNull();
    expect(bridge.shellOffers("photo.pick")).toBe(false);
    answer(PICK_HELLO);
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.shellOffers("photo.pick")).toBe(true);
    shell.replies.hello = () => Promise.reject("forbidden");
    await bridge.refreshHello();
    expect(bridge.shellOffers("photo.pick")).toBe(true);
    shell.replies.hello = HELLO;
    await bridge.refreshHello();
    expect(bridge.shellOffers("photo.pick")).toBe(false);
  });

  it("is false again once the handler is gone", async () => {
    const shell = installShell({ hello: PICK_HELLO });
    await bridge.startShell();
    shell.remove();
    expect(bridge.shellOffers("photo.pick")).toBe(false);
  });
});

describe("pickPhoto", () => {
  const pick = async (photo, opts) => {
    const shell = installShell({ hello: PICK_HELLO, photo });
    await bridge.startShell();
    return { shell, result: await bridge.pickPhoto(opts) };
  };

  it("asks with { maxPixel } (1024 unless a whole number 256–4096 is asked) and gives the photo as a JPEG File, byte for byte", async () => {
    const { bytes, data } = jpegBase64(5000);
    const { shell, result } = await pick({ name: "IMG_0042.JPG", type: "image/jpeg", data });
    expect(shell.named("photo.pick")).toEqual([{ name: "photo.pick", args: { maxPixel: 1024 } }]);
    expect(result.file).toBeInstanceOf(File);
    expect(result.file.name).toBe("IMG_0042.JPG");
    expect(result.file.type).toBe("image/jpeg");
    expect(new Uint8Array(await result.file.arrayBuffer())).toEqual(bytes);
    for (const [asked, sent] of [[2048, 2048], [256, 256], [4096, 4096], [255, 1024], [4097, 1024], [1000.5, 1024], ["2048", 1024]]) {
      shell.calls.length = 0;
      await bridge.pickPhoto({ maxPixel: asked });
      expect(shell.named("photo.pick")[0].args).toEqual({ maxPixel: sent });
    }
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["not a string", 42],
    ["a path", "../../etc/x.jpg"],
    ["a backslash", "a\\b.jpg"],
    ["hidden", ".x.jpg"],
    ["a control character", "a\u0000.jpg"],
    ["another extension", "IMG_1.HEIC"],
    ["too long", `${"a".repeat(120)}.jpg`],
  ])("a name that is %s becomes photo.jpg", async (_, name) => {
    const { result } = await pick({ name, type: "image/jpeg", data: jpegBase64().data });
    expect(result.file.name).toBe("photo.jpg");
  });

  it("decodes a large photo without the platform's fromBase64 too, in steps that yield to the page", async () => {
    const native = Uint8Array.fromBase64;
    delete Uint8Array.fromBase64;
    try {
      const { bytes, data } = jpegBase64(1_500_000);
      const steps = vi.spyOn(window, "setTimeout");
      const { result } = await pick({ name: "big.jpg", type: "image/jpeg", data });
      expect(new Uint8Array(await result.file.arrayBuffer())).toEqual(bytes);
      expect(steps.mock.calls.filter(([, ms]) => ms === 0).length).toBeGreaterThan(3);
      // Broken base64, and base64 of the wrong length, are still refused there.
      bridge.stopShell();
      expect((await pick({ name: "x.jpg", type: "image/jpeg", data: "/9j/4A$$" })).result).toEqual({ fallback: true });
      bridge.stopShell();
      expect((await pick({ name: "x.jpg", type: "image/jpeg", data: "/9j/4A==" + "AAAA" })).result).toEqual({ fallback: true });
    } finally {
      Uint8Array.fromBase64 = native;
    }
  });

  it("a buffer that cannot be had (the step decoder's allocation throws) falls back: it never rejects", async () => {
    const native = Uint8Array.fromBase64;
    delete Uint8Array.fromBase64;
    const { data } = jpegBase64(300_000);
    const Real = Uint8Array;
    vi.stubGlobal("Uint8Array", new Proxy(Real, {
      construct(target, args) {
        if (typeof args[0] === "number" && args[0] > 100_000) throw new RangeError("Array buffer allocation failed");
        return Reflect.construct(target, args);
      },
    }));
    try {
      const { result } = await pick({ name: "big.jpg", type: "image/jpeg", data });
      expect(result).toEqual({ fallback: true });
    } finally {
      vi.unstubAllGlobals();
      Uint8Array.fromBase64 = native;
    }
  });

  it("a cancel is { cancelled: true }", async () => {
    const { result } = await pick({ cancelled: true });
    expect(result).toEqual({ cancelled: true });
  });

  it.each([
    ["busy", { error: "busy" }],
    ["unreadable", { error: "unreadable" }],
    ["an error beside a cancel", { cancelled: true, error: "busy" }],
    ["an error beside a photo", { error: "busy", name: "a.jpg", type: "image/jpeg", data: jpegBase64().data }],
    ["null", null],
    ["a string", "photo"],
    ["an array", [1]],
    ["an empty object", {}],
    ["cancelled that is not true", { cancelled: "yes" }],
    ["a cancel beside a photo", { cancelled: true, name: "a.jpg", type: "image/jpeg", data: jpegBase64().data }],
    ["a cancel beside a type", { cancelled: true, type: "image/jpeg" }],
    ["a photo that says it is not cancelled", { cancelled: false, name: "a.jpg", type: "image/jpeg", data: jpegBase64().data }],
    ["another type", { name: "a.png", type: "image/png", data: jpegBase64().data }],
    ["no type", { name: "a.jpg", data: jpegBase64().data }],
    ["no data", { name: "a.jpg", type: "image/jpeg" }],
    ["empty data", { name: "a.jpg", type: "image/jpeg", data: "" }],
    ["data that is no string", { name: "a.jpg", type: "image/jpeg", data: [255, 216] }],
    ["base64 that does not decode", { name: "a.jpg", type: "image/jpeg", data: "/9j/4A$$" }],
    ["base64 of the wrong length", { name: "a.jpg", type: "image/jpeg", data: "/9j/4AA" }],
    ["base64 with line breaks", { name: "a.jpg", type: "image/jpeg", data: `${jpegBase64(60).data.slice(0, 40)}\n${jpegBase64(60).data.slice(40)}` }],
    ["bytes that are not a JPEG", { name: "a.jpg", type: "image/jpeg", data: btoa("GIF89a-not-a-jpeg") }],
  ])("a reply that is %s falls back to the file input", async (_, reply) => {
    const { result } = await pick(reply);
    expect(result).toEqual({ fallback: true });
  });

  it.each(["forbidden", "malformed"])("a refusal (%s) falls back", async (word) => {
    const { result } = await pick(() => Promise.reject(new Error(word)));
    expect(result).toEqual({ fallback: true });
  });

  it("a shell that does not know the call, and a browser, fall back", async () => {
    const { result } = await pick(undefined);
    expect(result).toEqual({ fallback: true });
    bridge.stopShell();
    delete window.webkit;
    await expect(bridge.pickPhoto()).resolves.toEqual({ fallback: true });
  });

  it("waits while the person looks through their photos (more than the 8 s of other calls), and falls back once its own limit has passed", async () => {
    vi.useFakeTimers();
    const shell = installShell({ hello: PICK_HELLO, photo: () => new Promise(() => {}) });
    await bridge.startShell();
    let result = null;
    bridge.pickPhoto().then((r) => (result = r));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(result).toBeNull();
    await vi.advanceTimersByTimeAsync(bridge.TIMEOUT_MS["photo.pick"]);
    expect(result).toEqual({ fallback: true });
    expect(shell.named("photo.pick")).toHaveLength(1);
  });
});

describe("savePhoto", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const photo = { url: "/api/attachments/" + id, type: "image/jpeg", name: "picture.jpg" };
  async function offering(reply) {
    const shell = installShell({ hello: { ...HELLO, calls: ["photo.save"] } });
    shell.replies["photo.save"] = reply;
    await bridge.startShell();
    return shell;
  }

  it("sends only the absolute address, type and file name for each kind of picture kept", async () => {
    const shell = await offering({ saved: true });
    for (const type of ["image/jpeg", "image/png", "image/webp", "image/gif"]) {
      const url = type === "image/png" ? window.location.origin + "/api/pictures/" + id + "/original" : photo.url;
      expect(await bridge.savePhoto({ ...photo, url, type, size: 90_000_000 })).toEqual({ saved: true });
      const sent = shell.named("photo.save").at(-1).args;
      expect(Object.keys(sent).length === 3 && sent.url === new URL(url, window.location.origin).href && sent.type === type && sent.name === photo.name).toBe(true);
    }
    expect(shell.named("photo.save")).toHaveLength(4);
  });

  it("only a plain denial means permission was refused", async () => {
    await offering({ denied: true });
    expect(await bridge.savePhoto(photo)).toEqual({ denied: true });
  });

  it("never gives a picture to a browser, a shell still to answer hello, or one that offers only the picker", async () => {
    expect(await bridge.savePhoto(photo)).toEqual({ fallback: true });
    const shell = installShell({ hello: PICK_HELLO });
    expect(await bridge.savePhoto(photo)).toEqual({ fallback: true });
    await bridge.startShell();
    expect(await bridge.savePhoto(photo)).toEqual({ fallback: true });
    expect(shell.named("photo.save")).toHaveLength(0);
  });

  it("believes neither a malformed answer nor a save or a denial with anything beside it", async () => {
    const shell = await offering(undefined);
    for (const reply of [undefined, null, [], true, {}, { saved: 1 }, { denied: false }, { saved: true, denied: true }, { denied: true, error: "busy" }, { saved: true, extra: 1 }, { error: "busy" }, { error: "download" }, { error: "unreadable" }, { error: "failed" }]) {
      shell.replies["photo.save"] = reply;
      expect(await bridge.savePhoto(photo)).toEqual({ fallback: true });
    }
  });

  it("allows ten minutes for permission, a slow download and the write before giving up on a shell that never answers", async () => {
    vi.useFakeTimers();
    const shell = await offering(() => new Promise(() => {}));
    const pending = bridge.savePhoto(photo);
    let answered = false;
    pending.then(() => { answered = true; });
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ fallback: true });
    expect(shell.named("photo.save")).toHaveLength(1);
  });

  it("checks the file name and the type before giving the shell an address", async () => {
    const shell = await offering({ saved: true });
    for (const bad of [
      { name: "" }, { name: "../file.jpg" }, { name: "a\\b.jpg" }, { name: ".hidden.jpg" }, { name: "a\n.jpg" }, { name: 1 }, { name: "a".repeat(256) },
      { type: "image/svg+xml" }, { type: ["image/jpeg"] }, { type: null }, { type: undefined }, { type: "IMAGE/PNG" }, { type: "text/plain" },
    ]) {
      expect(await bridge.savePhoto({ ...photo, ...bad })).toEqual({ fallback: true });
    }
    expect(shell.named("photo.save")).toHaveLength(0);
  });

  it("only accepts the viewer's two addresses on this site's own secure origin", async () => {
    const shell = await offering({ saved: true });
    const path = photo.url;
    const { origin, host } = window.location;
    for (const url of [
      undefined, null, {}, [path], "", "blob:" + origin + path, "data:image/png,", "http://" + host + path,
      "https://other.invalid" + path, "https://" + host + ".other.invalid" + path, "https://" + host + ":444" + path,
      "https://user@" + host + path, "//" + host + path, path + "?download", path + "#", path + "/", path + "/file",
      "/api/attachments/", "/api/attachments/bad", "/api/pictures/" + id, "/api/pictures/" + id + "/redraw",
      "/api/attachments/" + id + "%2Fother", "/api/attachments/" + id + "%5cother", "/api/attachments/" + id + "/original",
      "/api/other/.." + path, "/%2e" + path, "/api\\attachments/" + id, path + "\n", "/api/me", "/",
    ]) {
      expect(await bridge.savePhoto({ ...photo, url })).toEqual({ fallback: true });
    }
    expect(shell.named("photo.save")).toHaveLength(0);
  });

  it("even a path on the page itself is refused when the page is served over HTTP", async () => {
    const shell = await offering({ saved: true });
    const here = window.location.href;
    try {
      globalThis.jsdom.reconfigure({ url: "http://app.invalid/" });
      expect(await bridge.savePhoto(photo)).toEqual({ fallback: true });
    } finally {
      globalThis.jsdom.reconfigure({ url: here });
    }
    expect(shell.named("photo.save")).toHaveLength(0);
  });
});

describe("events from the shell", () => {
  it("pause and resume reach their subscribers; a subscriber that left is not called", async () => {
    const shell = installShell();
    await bridge.startShell();
    const paused = vi.fn();
    const resumed = vi.fn();
    const off = bridge.on("pause", paused);
    bridge.on("resume", resumed);
    shell.emit("pause");
    shell.emit("resume");
    off();
    shell.emit("pause");
    expect(paused).toHaveBeenCalledTimes(1);
    expect(resumed).toHaveBeenCalledTimes(1);
  });

  it("a subscriber that throws does not stop the others", async () => {
    const shell = installShell();
    await bridge.startShell();
    const second = vi.fn();
    bridge.on("pause", () => {
      throw new Error("x");
    });
    bridge.on("pause", second);
    shell.emit("pause");
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("an open with an in-app path is kept until someone takes it, once", async () => {
    const shell = installShell();
    await bridge.startShell();
    shell.emit("open", { path: "/chat/c-123" });
    expect(bridge.takeOpen()).toBe("/chat/c-123");
    expect(bridge.takeOpen()).toBeNull();
  });

  it("the latest open wins while none is taken, and watchers hear every one", async () => {
    const shell = installShell();
    await bridge.startShell();
    const heard = vi.fn();
    const off = bridge.watchOpen(heard);
    shell.emit("open", { path: "/chat/a" });
    shell.emit("open", { path: "/contacts" });
    expect(heard).toHaveBeenCalledTimes(2);
    expect(bridge.takeOpen()).toBe("/contacts");
    off();
  });

  it.each([
    ["an external address", "https://evil.example/chat/a"],
    ["a protocol-relative address", "//evil.example/chat/a"],
    ["a scheme", "javascript:alert(1)"],
    ["a backslash", "/\\evil.example"],
    ["a path that is no page of the app", "/api/me"],
    ["an encoded slash", "/chat/a%2fb"],
    ["an encoded backslash", "/chat/a%5Cb"],
    ["the service's own paths, however written", "/API/me"],
    ["an encoded letter of /api", "/%61pi/me"],
    ["an encoded letter, upper case", "/%41PI/me"],
    ["a double encoding", "/%2561pi/me"],
    ["the well-known files", "/.well-known/apple-app-site-association"],
    ["the well-known files, encoded", "/%2ewell-known/x"],
    ["the well-known files, upper case", "/.WELL-KNOWN/x"],
    ["a script or a data file of the site", "/assets/index-abc.js"],
    ["a file name", "/nothing.json"],
    ["a control character", "/chat/a\n/b"],
    ["an empty string", ""],
    ["a number", 5],
    ["null", null],
    ["an encoded dot segment out of the app", "/chat/%2e%2e/%2e%2e/api/me"],
  ])("an open with %s does nothing", async (_name, path) => {
    const shell = installShell();
    await bridge.startShell();
    const heard = vi.fn();
    bridge.watchOpen(heard);
    const load = vi.spyOn(bridge.loader, "assign").mockImplementation(() => {});
    shell.emit("open", { path });
    shell.emit("open", undefined);
    expect(heard).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(bridge.takeOpen()).toBeNull();
  });

  it("an open with a query or a fragment keeps only the path", async () => {
    const shell = installShell();
    await bridge.startShell();
    shell.emit("open", { path: "/chat/c-1?x=1#top" });
    expect(bridge.takeOpen()).toBe("/chat/c-1");
  });

  // The page lists `open`, so the shell no longer loads a URL itself: every same-origin path it sends is opened here.
  it.each([
    ["/terms", "/terms"],
    ["/privacy", "/privacy"],
    ["/contact", "/contact"],
    ["/signin", "/signin"],
    ["/register", "/register"],
    ["/forgot", "/forgot"],
    ["/verify?error=TOKEN_EXPIRED", "/verify?error=TOKEN_EXPIRED"],
    ["a reset link with its token", "/reset-password?token=Zx9_secret-token", "/reset-password?token=Zx9_secret-token"],
    ["a page the app does not know", "/nothing-here?a=1", "/nothing-here?a=1"],
  ])("a same-origin page that is not a signed-in app page (%s) is loaded as it is, query and all, and not queued", async (name, path, expected = path) => {
    const shell = installShell();
    await bridge.startShell();
    const load = vi.spyOn(bridge.loader, "assign").mockImplementation(() => {});
    const logs = ["log", "info", "warn", "error", "debug"].map((k) => vi.spyOn(console, k).mockImplementation(() => {}));
    shell.emit("open", { path });
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith(expected);
    expect(bridge.takeOpen()).toBeNull();
    expect(JSON.stringify(logs.map((l) => l.mock.calls))).not.toContain("token");
    void name;
  });

  it("an encoded slash in the QUERY is part of the value: a reset link whose token has one keeps it", async () => {
    const shell = installShell();
    await bridge.startShell();
    const load = vi.spyOn(bridge.loader, "assign").mockImplementation(() => {});
    shell.emit("open", { path: "/reset-password?token=a%2Fb%5Cc" });
    expect(load).toHaveBeenCalledWith("/reset-password?token=a%2Fb%5Cc");
    shell.emit("open", { path: "/terms?x=%2f%2F" });
    expect(load).toHaveBeenLastCalledWith("/terms?x=%2f%2F");
  });

  it("an encoded slash in the PATH is still refused, whatever follows", async () => {
    const shell = installShell();
    await bridge.startShell();
    const load = vi.spyOn(bridge.loader, "assign").mockImplementation(() => {});
    shell.emit("open", { path: "/terms%2f..%2fapi/me?x=1" });
    shell.emit("open", { path: "/a%5cb?x=1" });
    expect(load).not.toHaveBeenCalled();
  });

  it("`/` with a query is the verification landing, loaded with its query; a bare `/` is the app's list", async () => {
    const shell = installShell();
    await bridge.startShell();
    const load = vi.spyOn(bridge.loader, "assign").mockImplementation(() => {});
    shell.emit("open", { path: "/?error=TOKEN_EXPIRED" });
    expect(load).toHaveBeenCalledWith("/?error=TOKEN_EXPIRED");
    expect(bridge.takeOpen()).toBeNull();
    shell.emit("open", { path: "/" });
    expect(load).toHaveBeenCalledTimes(1);
    expect(bridge.takeOpen()).toBe("/");
  });

  it("an in-app address keeps going to the app's navigation, not to a load", async () => {
    const shell = installShell();
    await bridge.startShell();
    const load = vi.spyOn(bridge.loader, "assign").mockImplementation(() => {});
    shell.emit("open", { path: "/chat/c-9" });
    expect(load).not.toHaveBeenCalled();
    expect(bridge.takeOpen()).toBe("/chat/c-9");
  });

  it("subscribers hear the validated path, never the raw detail", async () => {
    const shell = installShell();
    await bridge.startShell();
    const heard = vi.fn();
    bridge.on("open", heard);
    shell.emit("open", { path: "/chat/c-1?x=1#y", evil: "<img>" });
    shell.emit("open", { path: "https://evil.example/" });
    expect(heard.mock.calls).toEqual([[{ path: "/chat/c-1" }]]);
  });

  it("appPathOf accepts the pages of the app and nothing else", () => {
    for (const ok of ["/", "/chat/c-1", "/chat/c-1/info", "/contacts", "/contacts/p-1", "/agents", "/agents/new", "/agents/a-1/edit", "/settings", "/settings/providers/pr-1"]) {
      expect(bridge.appPathOf(ok)).toBe(ok);
    }
    expect(bridge.appPathOf("/chat/c-1/")).toBe("/chat/c-1");
    for (const bad of ["/chat", "/chat/", "/nothing", "/register", "/terms", "chat/c-1", " /chat/c-1"]) {
      expect(bridge.appPathOf(bad)).toBeNull();
    }
  });
});

it("a request opens the list whether the shell forwards its path or only its conversation field", async () => {
  const shell = installShell();
  await bridge.startShell();
  for (const path of ["/contacts", "/chat/00000000-0000-0000-0000-000000000000"]) {
    shell.emit("open", { path });
    expect(bridge.takeOpen()).toBe("/contacts");
  }
});
