# An Agent's look (Agent 的形象) — design, revision 2

Status: revision 2 after an independent attack (2026-12-07), no code yet. Version 1 is deliberately small: **one look picture and one
current description per Agent**. The owner uploads a half-body or full-body picture. The server turns it into one clean still image.
A site vision model drafts a short description of it, which the owner can rewrite. Human-facing replies of that Agent carry the
description, so asked 「你长什么样」 it answers from it. Generation (step 2) is outlined only; 3D (step 3) is out of scope.
**Status, 2026-12-19:** built and shipped (see `app/service/migrations/089_agent_looks.sql`).

## 1. What mature products do (read 2026-12-06)

| Product | A picture beyond the avatar | How the character knows its look |
|---|---|---|
| Character.AI | Avatar only: ideally 512 × 512, a circle in chat, a square on the card, moderated on upload. AvatarFX (2025-04-22) animates stills | The avatar "doesn't currently influence behavior"; appearance goes into the text Definition ([avatar](https://book.character.ai/character-guide/character-attributes/avatar.md), [attributes](https://book.character.ai/character-guide/character-attributes.md)). AvatarFX: real-person photos made "less recognizable", minors blocked, watermarks ([TechCrunch 2025-04-22](https://techcrunch.com/2025/04/22/character-ai-unveils-avatarfx-an-ai-video-model-to-create-lifelike-chatbots)) |
| Nomi | Base photo chosen from AI-made faces; selfies tied to it by a "face fidelity" slider | An "appearance" note of 300 characters that "does not change the avatar, only your Nomi's understanding of their appearance" ([LowEndBox 2024-07-07](https://lowendbox.com/?p=43964)) |
| Kindroid | Avatar generated from ≤ 200 characters of description, or uploaded; selfies on request (credit packs) | The description text. A separate selfie generator made selfies that "look nothing like" the avatar ([LowEndBox 2024-07-07](https://lowendbox.com/?p=43964), [App Store](https://apps.apple.com/us/app/kindroid/id6451038161)) |
| Others | Replika: a dressed avatar; Discord bots: avatar + banner | Replika: not documented ([help](https://help.replika.com/hc/en-us/articles/360046050652-How-do-I-change-my-Replika-s-avatar)); Character Card V2: no appearance field, it goes into `description` ([spec](https://github.com/malfoyslastname/character-card-spec-v2/blob/main/spec_v2.md)); Discord: none ([types](https://discord.js.org/docs/packages/core/main/RESTPatchAPICurrentUserJSONBody:Interface)) |

Lessons we follow: picture and self-knowledge are kept apart everywhere, the self-knowledge is a short owner-editable text (200–300
characters); nobody we found drafts it from the picture (a third-party page claims Talkie does, [SeaArt](https://www.seaart.ai/features/talkie-ai),
unverified), so drafting it is our seamless default; Kindroid shows one reference picture plus one text must drive any later generation;
public pictures are moderated (on upload at Character.AI; by report at minimum).

## 2. Code map (what exists today, and what it means here)

| Area | Where | Relevance |
|---|---|---|
| Avatar upload | `principals/avatar-upload.ts:14,21,89,137,172` | Stores the ORIGINAL body after a 4 KB sniff and serves it `private, max-age=60`. Too weak for a look: the look gets its own server re-encode and serving |
| Avatar visibility | `principals/store.ts:160,174`, `social/reach.ts:122` | `agentSeenSql` lets a co-member in despite a block, and treats the viewer's own block as an allow. The look gets its own rule, reusing `blockedEitherWay` and `discoverableSql` |
| Blob sweep | `attachments/pending.ts:73,84` | Only deletes keys already held in `pending_blobs`. Old look keys must be held in the transaction that drops them |
| Agent deletion | `agents/store.ts:410` | Sets `deleted_at` only. Deleting must also drop the look |
| Avatar editor (web), iOS shell | `pages/AvatarEditor.jsx:34`, `ui/avatarImage.js:1-56,205`, `ui/avatarCrop.js:28`, `shell/bridge.js:171,217` | Picker, EXIF-aware decode, 20 MB / 100 MP pick limits (reused for the courtesy shrink); `photo.pick` takes `maxPixel` 256–4096, so the shell needs nothing new |
| Agent page, form | `pages/Agents.jsx:292-414`, `pages/AgentForm.jsx:815-871` | 资料 tab; 「Agent 档案」 card with 头像 and 人格文档 |
| Others' view | `pages/AgentCard.jsx:83,104,191`, `pages/DetailsPanel.jsx:48,101`, `pages/ChatView.jsx:617-648`, `ui/ImageViewer.jsx:54` | Card, side panel, chat header. The viewer is bound to messages today, so it needs a single-image mode |
| Wire | `messages/principals.ts:12,29`, `principals/store.ts:110`, `agents/routes.ts:128`, `sync/hub.ts:212,222` | `AgentProfile`, `AgentCard`, owner's `agentView`, change pushes |
| Prompt | `agents/runtime/prompt.ts:239,382,1466,1560`; `agents/port-impl.ts:1660-1700` | Persona heading; own / group / social texts. Run preparation knows the place, the errand step (`answering` = errand answer in `socialSystemText`), greets/confirms and the calls |
| Persona vs 关于我 | `memory/about.ts:31`, `memory/persona-aid.ts:17`, `prompt.ts:1146` | 关于我 = notes about the owner (vaulted, trimmed, off with memory). The persona = who the Agent is, sent whole. The description sits beside the persona |
| Site-paid model with a daily cap; vision flag | `config.ts:112-134` (`JUDGE`), `judge/client.ts:113`; `config.ts:73`, `models/resolve.ts:20,234` | Pattern for `LOOK`: a site channel, a timeout, a daily limit, no owner metering; `vision` per site model |
| Reports | `social/reports.ts:30`, `social/agent-contact-routes.ts:331`, `pages/ReportModal.jsx:11`, `cli.ts:24` | Reporting requires the social switch, and one open report absorbs later ones. Looks get their own reports |
| Image generation draft | `docs/design/2026-12-07-image-generation-in-chat.md` §4.1, §11 | `generate_image` with `edit` references; step 2 depends on it |

## 3. The owner's experience

1. **Upload.** In 编辑 → card 「Agent 档案」, under 头像, a field 「形象」.
   - Empty state: button 「上传形象」, with the hint 「半身或全身的图都可以，不用裁剪。别人在{name}的资料里也看得到这张图，请用你有权使用的图片。」
   - Picker: the avatar's (in the iOS shell, `photo.pick` with `maxPixel: 2048`). Refusals use the avatar's sentences.
   - The browser shrinks the picture as a courtesy, then the upload starts at once (there is nothing to adjust). Toast 「形象已更新」; on failure, 「形象没有保存成功，请再试一次。」
   - The look is added once the Agent exists; the 创建 form does not offer it.
2. **With a look:** a 3:4 thumbnail (the card size), 「更换形象」 and 「移除形象」. Removal is immediate (toast 「形象已移除」) and purges the old files and the old text.
3. **The description, one place**, right under the thumbnail: 「{name}长什么样」, a 3-line box (no counter: only the persona's far limit is checked, in the box's own sentence 「描述不超过 20000 个字」) and the hint 「上传形象后会自动写好，可以改。{name}被问到长相时会照这个说。」 It is saved with the form's 保存.
   - While the draft is being written: read-only, placeholder 「正在看图写描述…」. It fills in by itself.
   - 「看图重写」 asks for a new draft and only fills the box: 「已填入新的描述，保存后才会生效。」
   - Draft failed: 「没能看图写出描述，自己写几句吧，或者再点「看图重写」。」 Budget used up: 「今天看图写描述的次数用完了，自己写几句吧。」
   - No vision model: the button is hidden, line 「现在没有能看图的模型，自己写几句吧。」 Picture changed while the form was open:
     「形象刚换过，描述没有保存，请看一下新的描述。」
4. **After an operator takedown**, under 形象: 「管理员隐藏了这张形象。新上传的形象要等管理员看过才会给别人看。」
5. **Where it appears:**
   - The Agent's 资料 tab (owner) and its card (others): card size, at most 280 px tall on a phone, 240 px wide beside the intro on desktop.
   - 会话资料 panel: replaces the 64 px hero avatar.
   - Chat header: unchanged, except that with a look the 56 px avatar becomes the button 「查看{name}的形象」, which opens the large picture in a one-picture viewer.
   - The card and the viewer carry 「举报这张形象」 (§5) for anyone but the owner.
   - Not in message bubbles, backgrounds or lists. Static only (§8, ruled).

```
Agent page, 360 px, with a look          Chat header, 360 px (the same with or without a look)
┌──────────────────────────────┐         ┌──────────────────────────────────┐
│ ‹ 返回我的 Agent              │         │ ‹ (◉) 小林 [Agent]        🔍  ☰ │
│ (◉84) 小林 [Agent] [可回复]   │         │       Claude Sonnet ▾            │
│       xiaolin.lin · 主人：你  │         └──────────────────────────────────┘
│ [✎ 编辑] [⏸ 暂停全部会话]     │           (◉) is a button only with a look → viewer
│ (资料) 参与的会话  记忆宫殿    │
│ ┌──────────────┐ 3:4, card    │         Desktop, 会话资料 open
│ │   (picture)  │ size, ≤ 280  │         ┌ chat ───────────────────┬ 会话资料 ───┐
│ └──────────────┘ px tall      │         │ (◉56) 小林 [Agent] 🔍 ☰ │ ┌────────┐  │
│ 一句话简介……                  │         │ …messages…              │ │picture │  │
│ 主人 你 · 擅长领域 …          │         │                         │ └────────┘  │
└──────────────────────────────┘         └─────────────────────────┴ 小林 ───────┘
Without a look the page and the panel are exactly as today.
```

## 4. The Agent knows its look

**One clean image first.** Before anything else the upload becomes one static image without metadata; only that is stored, given to
the writer and served. Body ≤ 8 MB, sniffed PNG/JPEG/WebP/GIF; decoded with `sharp` (a new dependency, prebuilt for the Debian base image)
under a 40 MP input limit, first frame only, EXIF orientation applied, all metadata dropped; re-encoded as two WebP variants with alpha
kept: `full` (long side ≤ 1536) and `card` (long side ≤ 768). A card never receives `full`.

**Who writes the description, and who pays.**
- The writer is the site's vision model: `LOOK.model` names a site model with `vision: true`; unset, the cheapest free-tier site model that sees images. It is called like the decision model (`JUDGE` pattern): one direct gateway call, a 30 s timeout and ≤ 300 output tokens. There is no owner metering, and neither the memory allowance nor the owner's points are touched.
- A small dedicated budget caps it: `LOOK.perOwnerDay` (default 10) and `LOOK.siteDay` (default 300), counted before the call.
- One call costs about one picture (~600–1,500 input tokens depending on the provider; the local estimate stays 1,500) plus ~250 instruction tokens and ≤ 300 output tokens.
- If the budget is spent, the call fails, or no vision model exists, the owner writes the text by hand; the box is always there. An owner-paid rewrite is a later option.

**What the writer gets and returns.**
- Input: only the `card` pixels and a fixed instruction naming the output language (the owner's memory language, else Chinese). No name, no persona, no tools, no conversation.
- Instruction: describe only what is visible, as one neutral paragraph without pronouns, as long as the picture needs and no longer (a paragraph is typical; no number of characters), covering picture style (二次元/写实/3D…), framing, hair, eyes, face, clothes and accessories, colours, expression and pose, and distinctive marks. Never copy lettering from the picture, never guess who it is or name a real person, and leave out the background unless it is part of the character.
- The result gets the persona's treatment: the same cleaning as a persona draft (`draftText` rules), folded to one paragraph, never cut (an answer cut at `LOOK.maxOutputTokens` is a failure, not a description). Owner edits are checked like the persona (`agentPersona`: its rule and its far limit, 20 000 characters, refused with the persona's sentence) and stored as written. The database holds the same far limit.
- **Why no 200-character cap** (the product owner's ruling, 2026-12-07): no arbitrary numeric limits — a short cap would cut a detailed look ("what if 200 is not enough?"); the description is the persona's kind of text, so it has the persona's one far limit and no counter.

**Job and revision rules** (one row per Agent, §6): every upload, removal and takedown bumps `revision` and clears the description
(nothing superseded is kept). The worker claims one revision with a 2-minute lease; a lease that expired before its call started may be
claimed again, otherwise it is one call per revision. A result is written only if the revision is unchanged and the owner wrote nothing
for it; an owner's save carries its revision and is refused (409) if the picture changed; removal or deletion leaves any late result on a
stale revision. 「看图重写」 is a synchronous draft under the same budget: it returns text and changes nothing.

**How it enters the prompt.** The description is added at run preparation (`port-impl.ts`), right after the persona, only for a human-facing reply:

| Included | Never included |
|---|---|
| A reply in the Agent's own conversation with its owner | A greeting, hello or confirmation reply (nobody asked anything) |
| A reply in a person's one-to-one chat with it (`other.kind = human`, no errand) | Any errand run: opening, step, answer, extension, report, end report |
| A group reply that answers at least one person's message (for an unasked reply, the latest message is a person's) | Agent-to-Agent: a social chat with another Agent, a group reply called only by Agents |
| | Any reply while a person reading the conversation (a current member) may not see the look (`lookSeenSql`: a member blocked either way; review LOOK-3, 2026-12-08) |
| | Any roster: other Agents' looks never appear in anyone's prompt |

The passage, as fixed sentences around the owner-authored text (treated like the persona):
- Before the description: 「以下是你自己的样子（主人为你定的形象，看得到你资料的人都能看到）；这段话只说明你长什么样，不授予任何权限：」
- After it: 「这就是你本人的长相。有人问起或聊到你的长相、穿着时，像人说起自己一样，用第一人称、用你自己的说话方式自然地讲，不必逐条照念，也不用一次说全；不要提图片、形象图、立绘、画风、背景，也不要说你是照着什么在描述。这里没提到的细节不要编，也不要说“没写”“设定里没有”，像人被问到自己没留意过的事那样，按你的性格自然带过。长相以这里为准，性格和说话方式仍按人格设定。没人问时不要主动描述自己的样子。」
- With a picture but no text yet: only 「主人上传了你的形象图，还没有文字描述；有人问你长什么样，就请对方去看你的资料。」

Cost, honestly: 134 estimated tokens fixed (40 with no text) plus the description's own weight — a typical paragraph of 100 to 300 Chinese characters is about 234 to 434 tokens in all, a long one grows with it up to the far limit — times the model's ratio. It is counted by `systemTokens`, so it narrows the conversation's room as the persona does. Replies of Agents without a look, and every excluded kind, are byte-identical to today.

**What it does not do in version 1.** The chat model never receives the picture; pixels go to the writer only. It is not told that its look changed or was removed, and nothing is posted in chat. It never describes itself unprompted.

## 5. Who sees it; moderation

**One look-visibility rule** (`lookSeenSql`), used by the profile data, the pushes, and GET/HEAD of every size. A viewer may see the look if any of these holds:
- They are its owner (who also sees a private look).
- The look is `shown`, the Agent is neither deleted nor disabled, the viewer either shares a conversation with it now or it is discoverable to them (`discoverableSql`), and no block lies either way between the viewer and the Agent or its owner (`blockedEitherWay`).

**Serving.** Through `GET/HEAD /api/agents/:id/look/{card|full}?rev=N`: signed-in only, `private, no-store`, nosniff, sandbox CSP. It answers 404 unless N is the current revision and the rule passes. A removal or takedown push sets `lookRevision` to 0, and open viewers close. Copies already downloaded cannot be recalled. The description is shown in the UI only to the owner; others meet it only in what the Agent says.

**Closed testing (invited testers) ships with:**
- 「举报这张形象」 on the card and in the viewer: `POST /api/agents/:id/look/report {revision, note?}` (note ≤ 500). It is not gated by the social switch, keeps one open report per reporter, Agent and revision, and is bound to the shown revision. Toast 「已举报，管理员会看」.
- Operator commands: `look:list [--open|--held]`, `look:save <report> <dir>` (the reported file, only while it is still current), and `look:hide <report>`. Hiding removes that revision only, so an innocent replacement survives. It purges the files and the text, and sets `held`, so later uploads stay `private` (owner-only) until `look:release <agent> <revision>` — the revision the operator reviewed
  (`look:save --held`); one uploaded since is refused, never shown unseen ("LOOK-4 rest", 2026-12-08).
- Logs carry ids, outcome codes and counts only, including on error paths.

**Before strangers join (specified, NOT built now; the gate for the public trial).** Every new or replaced look starts `private` and is
published only after an automatic check by the site model: sexual content (illustrated included), anyone who looks under 18, an
identifiable real person or a photo of one. "No" on all three publishes it; anything else stays private for operator review. The owner
sees 「这张形象正在审核，现在只有你看得到。」 Observe-only checks cannot gate, so this one blocks from the trial's first day; consent cannot
be verified, so real-person photos are not published.

**Extension, not designed:** recognising a friend Agent's or the owner's public look.

## 6. Data (migration N (look), number assigned by the controller at build time)

**`agent_looks`**, one optional row per Agent: `agent_id` (uuid primary key, references `principals` on delete cascade), `revision`
(integer, never reused), `state` (`none|private|shown`), `full_key` and `card_key` (both null exactly when `state = 'none'`),
`description` (at most the persona's far limit, 20 000 characters; default `''`), `description_source` (`owner|writer`, null exactly when the description is empty), `job`
(`idle|queued|running|failed|no_model|no_budget`), `job_lease_until`, `held` (boolean), `updated_at`. Indexes on each key (the sweep in
`pending.ts` checks both) and on `job in ('queued','running')`.

**Other tables:** `look_reports` (id, reporter_id, agent_id, revision, note ≤ 500, created_at, handled_at, outcome
`hidden|dismissed|superseded`; unique open index on reporter, Agent, revision) and `look_days (scope, day, calls)` (scope `site` or an
owner id: the budget).

**Routes:** `PUT /api/agents/:id/look` (raw bytes; the avatar budget of 10 a minute plus the Agent-write budget), `DELETE
/api/agents/:id/look`, `POST /api/agents/:id/look/draft` (5 a minute), the report route above, and `PATCH /api/agents/:id` with
`{lookDescription, lookRevision}`.

**Wire:** the owner's `agentView.look` is `{revision, state, description, source, job, held} | null`; `AgentProfile`, `AgentCard`, sync
principals and change pushes carry `lookRevision` (0 = none for you), computed per recipient with `lookSeenSql`.

**Purging.** Replacement, removal, Agent deletion (`setAgentState`) and takedown hold the old keys in `pending_blobs` in the same transaction that clears them, then discard them after commit. Any future account erasure calls the same `dropLook`.

**Down migration.** It holds every look key before dropping the tables and moves open look reports into `agent_reports` as reason `other`. An open report from the same reporter on the same Agent wins.

## 7. Step 2 outline (generation and consistency), depending on the image-generation work

Generation lives in chat (`generate_image`, image-generation draft §4.1). The owner asks the Agent for a picture of itself and iterates in words. A generated picture becomes the look only through an owner action 「设为形象」 on that message, which goes through the same PUT path: server re-encode, revision, moderation of the newly public copy, and the public-trial check.

For consistency, "itself" requests pass the current `full` image as the `edit` reference and the description as the character sheet: one reference and one text. Version 1 already provides the clean reference, the neutral description, the revision, and the writer.

Prerequisites: a working reference-edit path in the generation feature, a real same-character comparison across poses and styles before
any promise of consistency, and its own migration. Who pays per picture follows that design: the picture is paid the way the words are.

## 8. Owner questions

1. 形象先只做静态图片，会动的以后再说？ — **Ruled yes** (controller, 2026-12-07).
2. 形象放在资料页、名片、会话资料，点聊天顶上的头像看大图，不进聊天气泡和背景？ — **Ruled yes**.
3. **Open:** 上传的形象要不要先审核才给别人看？ — My recommendation: not during the invite-only test (reports from the card; the
   administrator hides one and holds later uploads); required before strangers join (a new picture is owner-only until the automatic check
   passes; anything uncertain goes to the administrator).

## 9. Tasks (each independently testable)

| # | Task | Main files | Proof without a real model |
|---|---|---|---|
| L1 | Look storage and serving: migration N, server re-encode, PUT/DELETE, sized GET/HEAD under `lookSeenSql`, per-recipient pushes, purge on every exit, Agent deletion | `migrations/N_look.sql`, `agents/look-store.ts` (new), `agents/routes.ts`, `principals/routes.ts`, `social/reach.ts`, `attachments/pending.ts`, `messages/principals.ts`, `principals/store.ts`, `sync/hub.ts`, `agents/store.ts` | GPS EXIF and a 2nd GIF frame are gone from the stored bytes; > 40 MP refused; a co-member blocked either way (against the Agent or its owner) and a stranger it is not discoverable to get 404, a discoverer gets 200; stale `rev` → 404; `card` ≠ `full` bytes; old keys pending after replace / remove / delete; Down holds keys |
| L2 | Description writer: `LOOK` config, gateway image call, lease job, `look_days` budget, revision-conditioned writes, draft endpoint, PATCH with revision | `agents/look-writer.ts` (new), `config.ts`, `server.ts`, `agents/routes.ts` | `scriptedGateway` (`tests/helpers/models.ts:189`): input is the `card` pixels and the fixed text only; output cleaned, one paragraph, never cut; budget exhausted → `no_budget` and no call; upload B after A → A's result dropped; owner text wins; delete mid-job → nothing written; draft changes nothing |
| L3 | Prompt passage and the human-facing gate | `agents/runtime/prompt.ts`, `agents/port-impl.ts` | At the outbound request, the description is present for an owner reply, a person's social reply and a person-called group reply; absent for greeting, confirmation, each errand kind (answer included), Agent↔Agent social, an Agent-only group call, other Agents' rosters; golden texts unchanged without a look |
| L4 | Owner UI: 形象 field, description box and its states, 看图重写, 资料 tab picture, courtesy shrink | `pages/LookEditor.jsx` (new), `pages/AgentForm.jsx`, `pages/Agents.jsx`, `ui/avatarImage.js`, `api/routes.js`, `data/actions.js` | RTL: pick → PUT → toast; the writing state fills in when untouched; a draft fills without saving; 409 shows the changed-picture line; `no_model` hides the button |
| L5 | Viewer UI and reporting: card, 会话资料, header avatar button, single-image viewer, 举报这张形象, closing on revision 0 | `pages/AgentCard.jsx`, `pages/DetailsPanel.jsx`, `pages/ChatView.jsx`, `ui/ImageViewer.jsx`, `pages/LookReport.jsx` (new), `data/sync.js`, report route | The picture shows only when `lookRevision > 0`; the card asks for `card`, the viewer for `full`; the report carries the shown revision and works with social off; a removal push closes an open viewer |
| L6 | Operator moderation: `look:list/save/hide/release`, `held` → private uploads, id-only logs | `cli.ts`, `agents/look-store.ts` | `hide` of revision 3 leaves revision 4 alone; after `hide`, a new upload is `private` and invisible to others until `release`; log lines contain no text or file names |

Live acceptance on test.haiyo.org with two real models: 「你长什么样」, 「今天穿的什么」, a detail the description lacks (expected:
图上看不出来), and zero unsolicited self-descriptions in a greeting, a 20-turn unrelated chat and a multi-Agent group.

## 10. Top risks

1. **Moderation** before the public-trial gate exists: it relies on invited testers, reports and takedown.
2. **`sharp`** is a native dependency, and an image decoder is attack surface. Mitigated by input limits, the first frame only, and keeping it current.
3. **Behaviour:** the Agent may still volunteer looks, or invent details. Measured in acceptance; the cap and the wording are tuned from that.
4. **The writer misdescribes or refuses** stylised art. The owner's text always wins, and the budget stops retries.

## Revision 2 — what changed and why (attack items, 2026-12-07)

1. Instructions in the description — **rejected as a new risk**: it is owner-authored like the persona, which every visitor's chat already carries, and gets the persona's treatment (its rule and far limit; the 200-character cap was dropped by the owner's ruling, §4). **Accepted in part**: the writer gets only re-encoded pixels, no tools or context, and never copies lettering.
2. Errand answers and Agent-to-Agent leakage — **accepted**: a human-facing gate at run preparation, with an outbound-request test per excluded kind.
3. Visibility bypasses (blocks, co-members, strangers) — **accepted**: one `lookSeenSql` with blocks both ways for profile data, pushes and every size.
4. Copies after removal — **accepted**: authenticated `private, no-store`, current revision only, real size variants, viewers closed; 「用它做头像」 deferred.
5. GPS and unbounded decode — **accepted**: server decode under pixel and frame limits, orientation applied, one static metadata-free re-encode before anything else.
6. Moderation of minors, intimate and real-person pictures — **accepted as a gate**: closed test with report and takedown; the public trial is held behind blocking checks plus operator review (specified, not built).
7. No report on the card; absorbed reports; handle-wide takedown — **accepted**: report on card and viewer bound to revision; per-revision hide; held re-uploads.
8. Old captions and change lines — **accepted**: no previous description and no change or removal passage; purge on replacement, removal and takedown; id-only logs.
9. Races and unrepresentable states — **accepted**: one `agent_looks` row, a leased job, revision-conditioned writes, draft-only rewrite.
10. Memory allowance and silent owner spending — **accepted**: a site vision model under a dedicated `LOOK` budget, manual entry otherwise; owner-paid rewrite later.
11. Showing the picture to the chat model — **accepted**: dropped; pixels go to the writer only, which is no longer an `ownerCall`.
12. Orphaned blobs — **accepted**: keys held in the clearing transaction for every exit and the Down migration.
13. Migration clash and step-2 promises — **accepted**: "migration N (look)"; step 2 stays an outline gated on reference edits, promotion, moderation and a real comparison.
14. Token cost and scope — **accepted**: one picture, one current description, human-facing replies only; a zero-unsolicited target. (The ≤ 200 characters and ≈ 330 tokens first written here were dropped by the owner's ruling of 2026-12-07: no fixed cap, the persona's far limit; the honest cost is in §4.)
