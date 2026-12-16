# External Agents: the last slices before everybody can have them

Status: design and first slice, 2026-12-16 (lane/c-hext); reviewed (`.work/reviews/hext.out.md`) and reworked the same day (lane/c-hext2):
the site hands the file out only behind a switch of its own, the post-quantum identity first (below). Parents: `2026-12-01-external-agents-design.md` §4.7 (the
connector's packaging), `2026-12-08-external-agents-wiring.md`, `2026-12-10-connector-several-products.md`.

## The one thing that stops a stranger

Everything after the six digits works. Before them, a person has nothing to run: the card tells them to open the folder of Haiyo's source
code. Only the owner has one. The plan was an npm package (`npx haiyo-connect@…`); its name is the owner's to choose and its first
publication cannot be taken back, so it has waited for a decision that everything else no longer needs.

**The site can hand out its own connector.** It is one program of ours with no dependency, and the person is already on our page, signed in.

## What the person notices

On the card, after picking Claude Code or Codex:

1. 「下载 haiyo-connect」 — one file.
2. One line to run on that computer, with 「复制」:
   `node "$HOME/Downloads/haiyo-connect.mjs" --site https://haiyo.org --pair`
   It is the same line in PowerShell, on a Mac and on Linux, from any folder. Under it: if the browser saved the file somewhere else, put that
   place in the line.
3. The pairing code, the computer's name, the six digits — as today.

Afterwards the same line without `--pair` brings the Agent back online, from the 连接 card too, where the file can be downloaded again. An
old file says so itself and where to get the new one. Nothing is installed; deleting the file is all there is to take away besides 断开.

## The simplest mechanism

- `app/connector/build.mjs` bundles `bin/haiyo-connect.mjs` and what it imports into one plain, unminified `haiyo-connect.mjs` (the
  bundler the web app already has; only Node's own modules stay imports, and the build fails otherwise). The web app's `npm run build` runs
  it into its own `dist/`, so the file is served as every other file of the site is, at `/haiyo-connect.mjs`, and is always the version
  this site speaks to.
- The program starts two kinds of process that are itself: a login line it shows the owner, and the small go-between a product talks to
  (`mcp-shim`). Both now name one path — the program's own — and the second says `--mcp-shim`. In the source checkout that is
  `bin/haiyo-connect.mjs`; in the one file it is that file. One way of running, not two.
- The file says in one sentence that Node is too old, before anything else of it runs.
- **Handed out only when the deployment says so.** The file is in every web build, but the site serves it — and the card offers it — only
  while `EXTERNAL` has `enabled` AND `download` on (`download` off by default). The owner asked for the post-quantum identity before the
  connector is published (slice 4); a stranger who paired with today's key would have to pair again after it. Until then the card says
  plainly that the program is not public yet and gives testers the line that runs it from Haiyo's own code, as before this note.

## What this does not do

- **No Node, no connector.** Claude Code's own installer does not bring Node. The card says what the line needs and links Node's official
  download (one press). Decided 2026-12-16 against building Node's single executable application in the image now: it would need each
  system's own Node binary fetched into the build, a signature per system (an unsigned program is blocked on a Mac and warned about on
  Windows), and a real Mac — not small. It stays the next thing to take away, with the npm package.
- **It does not start with the computer.** Its own slice (2 below).
- No npm package, no self-update: the file is replaced by downloading it again. When the owner picks a name, the line becomes `npx …` and
  the download stays for who prefers it.
- The DeepSeek Harness plugin still needs to be in its 插件市场 (the owner's publication).

## What trusting the site for this file means

A person who runs it trusts haiyo.org with their computer, exactly as they would an npm package of ours — and the page that shows the line is
the same origin. It is served over TLS, is readable text, and is never fetched or replaced by itself.

## The slices

1. **The file and the card** (this lane): `build.mjs`, the program's one path, the web build and the image, the card's and the 连接 card's
   lines. Not checked: a browser's download on a stranger's computer.
2. **Stay online after a restart.** One question in the window after the first reply goes through: 「以后开机自动连接？」. Yes: an entry of the
   person's own account (a Startup shortcut on Windows, a LaunchAgent on a Mac), never a service, no administrator. 断开 or
   `--no-autostart` removes it. It changes the person's computer, so it is asked, once, and only there.
3. **Pictures.** `read_attachment` already serves an image to a product that may see one; `MEDIA` in `profile.ts` says nobody may, because
   nobody was measured. One picture through Claude Code and one through Codex on a real machine, then two words change.
4. **The post-quantum identity** (`2026-12-09-connector-pq-identity.md`), before `EXTERNAL.download` is turned on: a pairing made
   before it has to be made again after it. It waits for two measurements: the first Node 24.x with ML-DSA-65, and whether DeepSeek
   Harness's own runtime has it at all. If the second is no, that design needs one more page: the plugin carries its own implementation, or
   its connections are marked as the older suite and stay allowed.

## Words of others only after a proof (review BLOCK 1, 2026-12-16)

Claude Code reads its whole stdin before it shows its `init` (EXT-INITWAIT), so the check of its tools could only ever come after it had the
message. Now the first launch of an executable with its arguments in a window is a probe — the same program, launch block, environment and
run folder, given only our own neutral system text and line — killed at its init. Only a combination it proved is ever given a run's words
(then at once, its init still checked; one that fails later forgets its proof). The cost, honestly: one more start of Claude Code up to its
init the first time a window launches each combination (in practice once on the login, once on the key, and again after the product
updates itself or the site's tools change) — never per reply; and when Claude Code sends its first request before the kill lands, one tiny
request of ours on the owner's plan or key. Codex was already proven before its message: `debug prompt-input` prints the launch's tools with
no model call, every launch.

After the re-review the proof is for exactly what runs: the program by its real path (spawned by that path, so a link moved to another
version changes nothing), its size, time and contents (SHA-256), the launch block and environment, and every settings file Claude Code reads
— managed (`managed-settings.json`, `managed-mcp.json`, the `managed-settings.d` drop-ins; on a Mac the managed preferences; on Windows the
registry's policy keys), user, project and local. The print is taken again after the probe and once more after the launch started, before
its stdin has the message; anything different and nothing of the run is given. What a probe reports it cost is added to the run's cost.
Each launch now reads its program whole two or three times (a few tenths of a second for Claude Code's few hundred megabytes). Connectors
from before this (below 1.4.0) are refused by the site and told plainly to update. Left outside any proof: the organisation's settings a
signed-in launch fetches from the vendor — no file shows them; the launch's own init check still applies.
