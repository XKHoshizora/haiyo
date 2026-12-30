// A stand-in for what a browser has for notifications (jsdom has none of it): the permission, the push manager, the service worker's
// registration and what stands on the screen.
import { vi } from "vitest";

/** A public key as `GET /api/site` gives it: 65 bytes in base64url, 87 characters. `b` makes another one. */
export const siteKey = (b = 7) => btoa(String.fromCharCode(4, ...new Array(64).fill(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const KEY = siteKey();

const base64url = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/**
 * @param {object} [o]
 * @param {"default"|"granted"|"denied"} [o.permission] as the browser stands
 * @param {string} [o.answer] what the person answers the browser's question
 * @param {() => Promise<void>} [o.reach] awaited by `subscribe()`: rejects or never settles where the push service cannot be reached
 */
export function installBrowserPush({ permission = "default", answer = "granted", reach = async () => {} } = {}) {
  const before = { secure: Object.getOwnPropertyDescriptor(window, "isSecureContext"), sw: Object.getOwnPropertyDescriptor(navigator, "serviceWorker"), permissions: Object.getOwnPropertyDescriptor(navigator, "permissions") };
  const heard = new Set();
  const permissionHeard = new Set();
  const fake = {
    /** Everything that was done, in order. */
    order: [],
    reach,
    answer,
    subscription: null,
    /** What stands on the screen: `{ tag, data }`. */
    shown: [],
    registered: false,
    made: 0,
    say: (data) => [...heard].forEach((fn) => fn({ data })),
    show(data) {
      const n = { tag: data.tag ?? "", data, close: vi.fn(() => (fake.shown = fake.shown.filter((x) => x !== n))) };
      fake.shown.push(n);
      return n;
    },
    /** The permission as the person set it in the browser's own settings. */
    allow(value) {
      window.Notification.permission = value;
      for (const fn of [...permissionHeard]) fn();
    },
  };
  const make = (key) => {
    const n = (fake.made += 1);
    const subscription = {
      endpoint: `https://push.example/${n}`,
      options: { applicationServerKey: key },
      toJSON: () => ({ endpoint: subscription.endpoint, expirationTime: null, keys: { p256dh: `p-${n}`, auth: `a-${n}` } }),
      unsubscribe: vi.fn(async () => {
        fake.order.push(`unsubscribe ${n}`);
        if (fake.subscription === subscription) fake.subscription = null;
        return true;
      }),
    };
    return subscription;
  };
  const registration = {
    getNotifications: async () => [...fake.shown],
    pushManager: {
      getSubscription: async () => fake.subscription,
      subscribe: vi.fn(async ({ userVisibleOnly, applicationServerKey }) => {
        if (!userVisibleOnly) throw new TypeError("a push nobody is shown");
        fake.order.push("subscribe");
        await fake.reach();
        fake.subscription ??= make(applicationServerKey.buffer);
        return fake.subscription;
      }),
    },
  };
  fake.registration = registration;
  /** A subscription of an earlier visit. */
  fake.hold = (key = KEY) => {
    fake.registered = true;
    fake.subscription = make(Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)).buffer);
    return fake.subscription;
  };
  fake.keyHeld = () => fake.subscription && base64url(fake.subscription.options.applicationServerKey);
  const container = {
    register: vi.fn(async () => {
      fake.order.push("register");
      fake.registered = true;
      return registration;
    }),
    get ready() {
      return fake.registered ? Promise.resolve(registration) : new Promise(() => {});
    },
    getRegistration: async () => (fake.registered ? registration : undefined),
    addEventListener: (name, fn) => name === "message" && heard.add(fn),
    removeEventListener: (_name, fn) => heard.delete(fn),
  };
  fake.container = container;
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container });
  Object.defineProperty(navigator, "permissions", { configurable: true, value: { query: async () => ({ addEventListener: (_name, fn) => permissionHeard.add(fn) }) } });
  window.PushManager = function PushManager() {};
  window.Notification = {
    permission,
    requestPermission: vi.fn(async () => {
      fake.order.push("ask");
      await Promise.resolve();
      if (window.Notification.permission === "default" && fake.answer !== "default") fake.allow(fake.answer); // (Told as a change before it is answered.)
      return window.Notification.permission;
    }),
  };
  fake.remove = () => {
    for (const [target, name, was] of [[window, "isSecureContext", before.secure], [navigator, "serviceWorker", before.sw], [navigator, "permissions", before.permissions]]) {
      delete target[name];
      if (was) Object.defineProperty(target, name, was);
    }
    delete window.PushManager;
    delete window.Notification;
  };
  return fake;
}

/** The two routes the page calls (api/routes.js), recorded among `fake.order`. */
export function fakeWebPushApi(fake, over = {}) {
  return {
    registerWebPush: vi.fn(async () => {
      fake.order.push("POST");
      return { ok: true };
    }),
    removePushDevice: vi.fn(async () => {
      fake.order.push("DELETE");
      return { ok: true };
    }),
    ...over,
  };
}
