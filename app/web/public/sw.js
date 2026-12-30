// The page's service worker: it shows what the browser's push service brings while nobody looks at the page, and opens what is clicked
// (src/shell/webPush.js registers it; docs/design/2026-12-31-browser-notifications.md). Served as it is written: no import, no build. It
// answers no request and keeps no file, so it can never serve an old page.
//
// A push says { tag, title, body, path, seq?, quiet?, icon? }. `tag`: the chat's id, or what else the notification stands for; `seq`: the
// message's number in its chat; `quiet`: the line that takes a recalled message's place. Every push ends in a notification: a browser that is
// shown nothing takes the permission away.
const NAME = "Haiyo";
const NEWS = "你有新消息";
const MARK = "/assets/agent-family-mark-v2.png";

/** What a push says, each part of it only as what it should be; the rest is the product's own. */
function read(data) {
  let said = null;
  try {
    said = data.json();
  } catch {
    // (Nothing in it, or nothing that can be read.)
  }
  const words = (value) => (typeof value === "string" && value.trim() !== "" ? value : null);
  return {
    tag: words(said?.tag),
    title: words(said?.title) ?? NAME,
    body: words(said?.body) ?? NEWS,
    path: words(said?.path) ?? "/",
    icon: words(said?.icon) ?? MARK,
    seq: Number.isSafeInteger(said?.seq) ? said.seq : null,
    quiet: said?.quiet === true,
  };
}

/**
 * What is shown for `said`: itself, or once more what stands for its chat (`shown`; null: nothing does), and whether without a sound. `inUse`: a
 * window of ours has the focus. Pushes come in any order and more than once.
 */
function decide(said, shown, inUse) {
  const again = { notice: shown, silent: true };
  if (said.seq === null) return { notice: said, silent: inUse };
  if (said.quiet) return shown && shown.seq !== said.seq ? again : { notice: said, silent: true };
  if (shown && shown.seq !== null && said.seq <= shown.seq) return again;
  return { notice: said, silent: inUse };
}

const windows = () => self.clients.matchAll({ type: "window", includeUncontrolled: true });

async function show(said) {
  let standing = [];
  let open = [];
  try {
    open = await windows();
    if (said.tag) standing = await self.registration.getNotifications({ tag: said.tag });
  } catch {
    // (Not known: shown as it came.)
  }
  const { notice, silent } = decide(said, standing.at(-1)?.data ?? null, open.some((w) => w.focused));
  // (The same tag alone does not replace in every browser.)
  for (const n of standing) n.close();
  await self.registration.showNotification(notice.title, { body: notice.body, icon: notice.icon, tag: notice.tag ?? "", data: notice, silent });
  // An open page closes it again if this person has read that far meanwhile.
  for (const w of open) w.postMessage({ type: "shown" });
}

/** One push after another: each looks at what the one before it left. */
let last = Promise.resolve();
self.addEventListener("push", (event) => {
  const said = read(event.data);
  const turn = last.then(() => show(said));
  last = turn.catch(() => {});
  event.waitUntil(turn);
});

/** The address of `path` on this site, or of the app's first page for anything else. */
function addressOf(path) {
  const { origin } = self.location;
  try {
    const url = new URL(path, origin);
    if (url.origin === origin) return url.href;
  } catch {
    // (No address at all.)
  }
  return `${origin}/`;
}

/** Whether a window is the app: not a public page (src/legal/docs.js), an assistant's question or a file, each open in a tab of its own. */
const isApp = (w) => !/^\/(terms|privacy|contact|helplines|connect|api)(\/|$)/.test(new URL(w.url).pathname);

async function go(path) {
  // (The window used last comes first.)
  const app = (await windows()).find(isApp);
  if (app) {
    try {
      await app.focus();
      app.postMessage({ type: "open", path });
      return;
    } catch {
      // (It may not come to the front: a new one does.)
    }
  }
  await self.clients.openWindow(addressOf(path));
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(go(event.notification.data?.path ?? "/"));
});

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
