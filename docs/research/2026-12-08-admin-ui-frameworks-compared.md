# Admin UI frameworks, compared properly

Research for the back office's screen layer only. Everything else in the foundation design ([2026-12-07-admin-foundation.md](../design/2026-12-07-admin-foundation.md), revision 2) is decided and not compared here: a separate admin app on its own origin, named server-side commands (permission → transaction → receipt → audit), no generic create/update/delete, a separate operator login with TOTP, metadata only. This document re-opens one line of it, §2b ("Screens — react-admin 5.15.7 … through an explicit adapter"), because the owner asked for a proper comparison. It builds on, and in places disagrees with, the earlier survey [2026-12-07-admin-backoffice-and-trial-points.md](2026-12-07-admin-backoffice-and-trial-points.md).

**Every web page, npm record and GitHub figure below was read on 2026-12-06** (the machine date of this session). Nothing was installed and no repository was cloned.

---

## Plain summary (for the owner)

1. There are three sensible ways to build the back office's screens. One is a ready-made **admin framework** that decides how every page is organised (react-admin). Another is a big **box of ready-made Chinese parts** (tables, forms, pop-up dialogs) that we put together ourselves (Ant Design). The last is **building our own parts** on a small free table engine (TanStack Table).
2. In our design, every operator action is a checked "command", never "edit this row". So the frameworks' biggest feature, automatic add/edit/delete pages, is something we would switch off. What we actually use is lists, detail pages and dialogs, and parts boxes do those just as well.
3. **First choice: Ant Design 6 used as a parts box, plus a thin layer of our own.** Ant Group (the company behind Alipay) builds it, it has received 42 updates this year, and its Chinese text, dates and numbers are built in by native speakers. It brings 76 packages, all under the MIT license.
4. **Second: react-admin, the earlier pick.** It is healthy and gives more structure for free. But nobody maintains a current Simplified Chinese pack for it (we would own about 180 interface sentences), it thinks in page numbers where we use "next / previous", and it is tied to an older version of its router library (React Router 7).
5. **Third: build our own parts.** It has the fewest outside dependencies (14 packages). But we would write and look after about 1,450 lines of our own building blocks (about 450 more than with the first choice), including keyboard and screen-reader behaviour.
6. Ant Design's "Pro" add-on (ProTable and friends) is the most complete Chinese admin kit. But its version for Ant Design 6 has existed only as unfinished test builds for 16 months, and one person writes most of it. Option 1 lets us add it later without rebuilding anything.
7. Not recommended: **Refine** (the company now presents an AI app builder on its home page, and its framework's last release was in April 2026), **Arco** (paused in 2024, with open React 19 problems), two **abandoned table add-ons** (Material React Table, Mantine React Table), and **AdminJS, Payload, Directus, Appsmith**, which want to edit database tables directly.
8. Day to day, a new module such as 邀请码 (a list, a detail page and a 撤销 dialog) costs about the same in all three options: about 4 files and 200–250 lines. The real differences are the one-time setup and whom we depend on for the next two years.
9. None of the recommended projects has ever changed its license. Directus, NocoDB and Budibase already use source-available or copyleft terms and stay excluded. Every package we would install is MIT or similarly free for closed commercial use.
10. Nothing here is urgent. Decide at the first vertical slice by building the 邀请码 screen once in the chosen option. The server side (commands, audit log, the two logins) is the same whichever screen kit we pick.

---

## 1. The yardstick: what our admin needs from a UI library

From the foundation design (§1.2, §2b, §2g, §3):
- **Read-heavy lists** over large tables (people lookups, ledger, usage, audit, invites, reports) with **server-side keyset paging** ("next / previous", no total count), allow-listed filters and sorts, and some column choice. Person lookup is an exact match, not browsing.
- **Detail pages with tabs**: for example the person page with summary, 点数流水, 用量 and 操作记录.
- **Command dialogs**: a reason category, an optional case reference, an amount, a before→after preview, consequence text, a confirmation that stays disabled until something is typed, re-proof of password and code inside the dialog, an operation id kept until a receipt shows, and the 「发出去了没有还不确定」 state. **No UI library provides these semantics.** In every option the dialog's state machine (about 300 lines, §6) is ours. A library only supplies the modal, radio buttons, inputs and validation display.
- **Role-aware** menus, tabs and buttons (the server checks again in every case).
- **Simplified Chinese only**, one operator at first and about 20 modules over time. Dates and numbers in Chinese formats.
- **Charts** for spend per day and per model, **image and text preview** for report material, and **privacy defaults**: filters such as e-mail addresses must not land in URLs or `localStorage`.
- **No generic CRUD** anywhere. Coding agents will write most modules.

What our own user app already has (`app/web`): React 19.3.1, Vite 8 and plain CSS with about 26 tokens. Its hand-written primitives include `Modal`, `Field`, `Btn`, `Select`, `Toast`, `KV`, an `ImageViewer` with zoom (329 + 60 lines) and its own small router (`auth/router.js`). It has **no** table, tabs, pager, date picker, menu layout, router library, query library or form library (`app/web/package.json`, `app/web/src/ui/`).

## 2. Method, and what "verified" means here

- **npm:** `npm view <pkg> --json` for version, `license` field, publish times, dependencies and peer dependencies. "Releases in the last 12 months" counts stable versions published since 2025-12-06.
- **GitHub:** the REST API (read-only) gave stars, latest releases, and issues opened, closed and open since 2025-12-06, from the search API. Merged pull requests come from the same search. **Commit concentration** comes from `/stats/contributors`: commits on the default branch in the last 52 weeks, by author. "Humans for 50 %" is the number of non-bot authors who together made half the human commits, a rough bus-factor.
- **LICENSE files:** the first line of each repository's LICENSE file, quoted.
- **Dependency trees:** a script resolved the minimal install of each option from registry metadata, without installing. It follows npm's rules approximately: it prefers the `latest` tag, includes required peer dependencies and skips optional and platform-specific ones. Counts are unique `name@version`. Task A of the foundation re-freezes the real lockfile. The react-admin set gives 139 packages here, the same number the foundation's lockfile gave, which suggests the script is close.
- **Bundle weight:** the bundlephobia API (`https://bundlephobia.com/api/size?package=<pkg>@<ver>`), min+gzip of the **whole package**. Real apps import a subset, so read these as upper bounds for comparison, not as what we would ship. Two figures look wrong and are flagged.
- **Estimates** (lines and files) are mine. The reasoning is shown next to each one.

Source tags used below: **[npm]** = npmjs registry record, `https://www.npmjs.com/package/<name>`. **[gh]** = GitHub API for that repository, `https://github.com/<owner>/<repo>`. **[tree]** = the dependency script above. **[bp]** = bundlephobia. Numbered sources such as [S3] are listed at the end. All were read on 2026-12-06.

---

## 3. Candidates in detail

### 3.1 react-admin 5 (Marmelab), with ra-core and Shadcn Admin Kit

**Licenses.** The LICENSE.md opens with "The MIT License (MIT) Copyright (c) 2016-present, Francois Zaninotto, Marmelab" [gh marmelab/react-admin]. Every core package we would install is `"MIT"` [npm]: `react-admin`, `ra-core`, `ra-ui-materialui`, `ra-i18n-polyglot` and `ra-language-english` (all 5.15.7). The notable transitive packages are MUI 9.6.0 (MIT) and the 10 non-MIT but permissive ones listed in §9 [tree].

**Paid tier.** The **Enterprise Edition** costs 145 €/month for up to 2 developers, 290 €/month for up to 10, and from 590 €/month for unlimited developers, billed annually [S1]. Behind it are `ra-rbac`, `ra-audit-log`, `ra-history`, `ra-realtime`, `ra-datagrid-ag`, `ra-editable-datagrid`, `ra-form-layout`, `ra-navigation`, `ra-search`, `ra-tree`, `ra-markdown`, `ra-calendar`, `ra-scheduler`, `ra-json-schema-form`, `ra-soft-delete`, `ra-tour`, `ra-ai` and `ra-enterprise` [S1]. The page names no license for these modules. It says only that "The module license only prevents you from creating competing derivative products" [S1]. **We need none of them**: our RBAC and audit log are server-side by design.

**Maintenance.**
| Signal | Value | Source |
| --- | --- | --- |
| Latest | 5.15.7, 2026-11-13 | [npm] |
| Stable releases in the last 12 months | 19 | [npm] |
| Stated cadence | "one bugfix release every week and a new minor release every month" (Feb 2026) | [S2] |
| Issues, last 12 months | 59 opened, 80 closed, 41 open now; 297 PRs merged | [gh] |
| Commit concentration | 33 authors; 2 humans make half (fzaninotto 326, slax57 112, ThieryMichel 103, WiXSL 99) | [gh] |
| Funding | Marmelab, a company; Enterprise Edition subscriptions | [S1] |
| Last two majors | v4 2022-04-13 → v5 2024-06-20. v5 "will require about 2 days of work" for "a react-admin app with 50,000 lines of code"; v4 went into maintenance mode | [npm], [S3] |
| API churn inside v5 | 5.8 added `<DataTable>` as "a modern, drop-in replacement for `<Datagrid>`"; `<Datagrid>` "won't get new features" | [S4] |
| React 19 | peer `react ^18 \|\| ^19` | [npm] |
| Pins | `react-router ^6.28.1 \|\| ^7.1.1` (not 8; React Router 8 shipped 2026-06-17); `@tanstack/react-query ^5.83.0`; `react-hook-form ^7.72.0`; `@mui/material ^5 \|\| ^6 \|\| ^7 \|\| ^9` | [npm] |
| Router 8 | PR "Add support for React router v8" open since 2026-06-22; the maintainer asked for "an entirely new adapter … in a new package" | [gh issue 11289] |
| Router abstraction | 5.14 added a pluggable `routerProvider` and a TanStack Router adapter (`ra-router-tanstack`) | [S2] |

**What it gives our shape.**
- **Lists:** `List`, `DataTable`, filters as inputs, sort and column choice. **Keyset paging:** `getList` may omit `total` and return `pageInfo {hasNextPage, hasPreviousPage}` [S5]. But requests always carry `pagination: {page, perPage}`, and the docs do not cover cursors [S5]. Our adapter must keep a page→cursor map per filter and sort; foundation §2b already plans this.
- **Detail pages and tabs:** `Show`, `TabbedShowLayout` and `ReferenceManyField`.
- **Command dialogs:** MUI `Dialog` plus react-hook-form. The state machine is ours.
- **Roles:** `canAccess` in the free core (foundation §2b).
- **Chinese:** react-admin's docs list only community packs [S6]. The Simplified one, `@haxqer/ra-language-chinese`, is at 4.16.2, targets `ra-core ^4.16.2`, was last pushed 2023-12-05 and has 3 stars [npm], [gh]. The English pack has about **180 message keys** that we would translate and keep current across upgrades (counted in `ra-language-english@5.15.7/src/index.ts`). MUI's own component strings and the date pickers need their own locale objects on top.
- **Dates and numbers:** field components use `Intl` via `locales`. **Theming:** the MUI theme. **Accessibility:** MUI is strong, and a search for open "a11y / accessibility / screen reader" issues returned 0 [gh].
- **Data:** built on TanStack Query. **Image preview:** `ImageField` only; a lightbox is ours. **Charts:** none built in.
- **Turning off CRUD:** per screen. Leave out `edit` and `create` on `Resource`, set `bulkActionButtons={false}` and `exporter={false}`, and make `create`, `update` and `delete` throw in the adapter (foundation §2b). Two privacy defaults must be switched off: filters synced to the URL, and the store kept in `localStorage`. Foundation §2b uses `disableSyncWithLocation` and `memoryStore()` for this.

**Weight.**
- Bundle: `react-admin` 376 kB min+gzip as a whole package (includes MUI); `ra-core` alone is 78 kB [bp].
- Minimal install (react-admin + MUI + router + query + react-hook-form + `uqr`): **139 packages**, 129 MIT and 10 other permissive [tree].
- Styling is Emotion, a runtime CSS-in-JS. It works with today's `style-src 'self' 'unsafe-inline'` (`app/service/src/web.ts`). Dropping `'unsafe-inline'` later would need nonce plumbing.

**Exit cost in two years.** Screens (about 20 modules), the data-provider adapter, the auth and i18n providers, and the `<Admin>/<Resource>` routing would be rewritten. The service API and the command dialog's logic survive, because foundation §2b keeps framework types out of the service.

**AI-assisted development.**
- Modules are compact and declarative, and the docs are very large.
- No `llms.txt` exists at `marmelab.com/react-admin/llms.txt`, `/ra-core/llms.txt` or `/shadcn-admin-kit/llms.txt`: all three returned 404 on 2026-12-06.
- Agents trained on older material produce `<Datagrid>`, v4 patterns and v3 `admin-on-rest` habits. The 5.8 `<DataTable>` change makes this worse [S4].

**Known pitfalls.**
- Its own docs: "sometimes react-admin may require you to override several components just to enable one specific feature … we accept it", and "you cannot directly pass a list of actions to the `<Edit>` component" [S7].
- Page-number paging against keyset APIs. The cursor RFC #1510 was closed in 2018; partial pagination was discussed in #6300, closed in 2021. Neither gives cursors [gh].
- No current zh-CN pack; the React Router 8 lag.

**3.1b — ra-core plus Shadcn Admin Kit (same company).**
- `ra-core` is now presented as a "Headless Single-Page Application Framework for React", "Used by React-admin, shadcn-admin-kit" [S8].
- Shadcn Admin Kit (MIT, "Copyright (c) 2025 marmelab") is a kit whose components live in your own project (`@/components/admin/...`). It uses "shadcn/ui & Base UI", Tailwind, React Router, TanStack Query, React Hook Form and ra-core [S9].
- It is young: repository created 2025-05-02, v1.0.0 on 2026-02-19, and **v2.0.0 on 2026-09-04** moving to Base UI. It has 1,168 stars [gh]. The npm package `shadcn-admin-kit` lags at 1.0.7 (2025-11-20) [npm].
- Core runtime set: about 90 packages [tree], plus Tailwind as a build tool.
- It keeps react-admin's page and paging model and its i18n keys, but the UI code becomes ours. It is attractive only if we also adopt Tailwind, which `app/web` does not use.

### 3.2 Refine (refinedev)

**Licenses.** The LICENSE opens with "MIT License Copyright (c) 2022 Refine Development Inc." [gh]. Every `@refinedev/*` package is `"MIT"` [npm]. **Paid tier:** the home page now presents an AI builder, "Internal software at the speed of AI", with paid plans offering "priority support, trainings and consulting" [S10]. The framework's docs now live under `refine.dev/core/` [S11]. The core README says "Refine CORE also powers Refine's purpose built AI agent" and calls Core "a community-driven project" [S12].

**Maintenance.**
| Signal | Value | Source |
| --- | --- | --- |
| `@refinedev/core` latest | 5.0.12, **2026-04-02**; 6 releases in 12 months | [npm] |
| Repository last push | 2026-09-10 | [gh] |
| Issues, last 12 months | 75 opened, 59 closed (backlog growing), 33 open | [gh] |
| Commit concentration | 11 authors; 1 human makes half (DoguhanOzgurAkca 117 of 242) | [gh] |
| Last two majors | v4 2023-03 → v5 2025-09-03 ("Refine v5" post of 2025-09-18; hook return shapes moved under `query`/`result`; codemod) | [npm], [S13] |
| UI packages' pins | `@refinedev/antd` 6.0.3 (2025-10-23) needs **antd ^5.23** and old `@ant-design/pro-layout ^7.21.1`; `@refinedev/mantine` 3.0.2 needs **@mantine/core ^5.10.4** (Mantine is at 9); `@refinedev/mui` 8.0.2 needs **@mui/material ^6.1.7** (MUI is at 9) | [npm] |
| shadcn | a registry: components "are added to your project's source code" via `ui.refine.dev/r/...` | [S11] |
| i18n | bring your own `i18nProvider`; default strings are English; no Chinese shipped | [S14] |

**Fit, weight, exit and AI.**
- Same shape as react-admin: data, auth and access-control providers, with page-based `useTable`.
- Refine + antd 5 minimal install: **192 packages** [tree]. The headless core alone (core + router + react-table + react-hook-form): 47 [tree]. Bundle: `@refinedev/core` 47 kB and `@refinedev/antd` 100 kB [bp].
- Exit cost is like react-admin's.
- No `llms.txt` at `refine.dev/llms.txt` or `/core/llms.txt` (404).

**Verdict.** The license is fine. The bet is not: the integrations sit one to four majors behind their UI libraries, and the company's main product is now something else.

### 3.3 Ant Design 6, with or without ProComponents (Ant Group)

**3.3a — antd used as a parts box (no Pro, no Umi).**

**Licenses.** The LICENSE opens with "MIT LICENSE Copyright (c) 2015-present Ant UED" [gh]. `antd` 6.7.2, `@ant-design/icons` 6.3.4 and `dayjs` 1.11.23 are `"MIT"` [npm]. antd 6 alone resolves to **70 packages, all MIT** [tree]. There is no paid tier.

**Maintenance.**
| Signal | Value | Source |
| --- | --- | --- |
| Latest | 6.7.2, 2026-11-23; **42** stable releases in 12 months | [npm] |
| Issues, last 12 months | 904 opened, 1,204 closed, 963 open; 2,313 PRs merged | [gh] |
| Commit concentration | 76 authors; 4 humans make half | [gh] |
| Majors | v4 2020-02-28 → v5 2022-11-18 → v6 2025-11-21 | [npm] |
| v6 migration | "You no longer need the `@ant-design/v5-patch-for-react-19` package"; "`antd@6` requires React >= 18" | [S15] |
| v5 after v6 | "The v5 main branch will switch to v5.x-stable and enter a 1-year maintenance period" (post of 2025-11-24); last v5 is 5.29.3, 2025-12-18 | [S16], [npm] |
| Pins | none (peer `react >=18`) | [npm] |

**What it gives our shape.**
- **Lists:** `Table`'s `onChange` reports pagination, filters and sorter, and "If it is server-side sorting, set to `true`" [S17]. For keyset paging we set `pagination={false}` and draw 上一页 / 下一页 ourselves, about 40 lines. There is no page→cursor mapping layer, because the UI asks the API for `after` / `before` directly.
- **Detail pages:** `Descriptions` and `Tabs`. **Command dialogs:** `Modal` plus `Form` with rules; `Form.useWatch` can drive "disabled until typed".
- **Image preview:** `Image` has preview on by default ("Click the image to zoom in"), plus `PreviewGroup` and rotation [S18].
- **Roles:** our menu items filtered by our permissions.
- **Chinese:** `antd/locale/zh_CN` is maintained in the antd repository by its own team (a 164-line file in 6.7.2, which pulls in Pagination, DatePicker and Calendar strings) [unpkg antd@6.7.2]. It is set once via `ConfigProvider locale` [S19]. Dates use dayjs with `zh-cn`.
- **Theming:** design tokens and a dark algorithm in `ConfigProvider`.
- **Accessibility:** weaker. Issue #31012, "Various more intricate controls have serious accessibility issues", has been open since 2021-06-16. A search for open "a11y / accessibility / screen reader" issues returns 61 [gh].
- **Data:** none built in; we use TanStack Query.
- **Charts:** none in antd itself. Options: `@ant-design/plots` 2.6.8 (MIT, G2-based, 2025-12-24, 2 releases in 12 months), ECharts 6.1.0 (Apache-2.0, 2026-05-19) or Recharts 3.11.3 (MIT, 13 releases) [npm]. This is a separate choice at B5.
- **Turning off CRUD:** nothing to turn off. **Privacy defaults:** nothing is persisted unless we persist it.

**Weight.**
- `antd` is 450 kB min+gzip as a whole [bp]. The tree-shaken size for our subset is **not measured**; measure it in slice A.
- antd + TanStack Query + React Router 8 + `uqr`: **76 packages, all MIT** [tree].
- Styling is runtime CSS-in-JS (`@ant-design/cssinjs`). It works with today's `'unsafe-inline'`, and `ConfigProvider` has a `csp: { nonce }` option [S19].

**Exit cost.** Component markup in each screen. Our kit's hooks (queries, the cursor stack, the command state machine) survive if they are kept separate from antd components.

**AI-assisted development.** This option has the best machine-readable docs of all the candidates:
- `ant.design/llms.txt` and `llms-full.txt` (2.1 MB) both answered 200.
- An official MCP server ships in `@ant-design/cli`. It has tools such as `antd_info`, `antd_demo` and `antd_changelog`, and "You can pin a specific antd version" [S20].
- antd is heavily represented in public code, and its docs exist in Chinese and English.

**Known pitfalls.**
- The weaker accessibility (above).
- In 2018 a hidden "Christmas easter egg" changed primary buttons on 25 December. Issue #13098 drew 187 comments, for example "I cannot use this library professionally with this applied" [gh]. The lesson: pin exact versions and read changelogs, which the foundation already requires.
- The bundle is large.

**3.3b — ProComponents (`@ant-design/pro-components`: ProTable, ProForm, ProLayout, ProDescriptions).**

**Licenses.** MIT. LICENSE.md: "The MIT License (MIT) Copyright © 2023 <copyright holders>" [gh]. There is no paid tier.

**The release state is the finding.**
- npm's `latest` is **2.8.10, published 2025-07-17**. Its peer is `antd ^4.24.15 || ^5.11.2`, so it does **not** support antd 6 [npm].
- Every 3.x build on npm is a pre-release. The first was 3.0.0-beta.1 on 2025-07-24; the newest is `3.1.16-0` on 2026-11-26 under the `beta` tag, with peer `antd ^6.0.0`. There have been **34 pre-releases in 12 months and no stable 3.x on npm** [npm].
- On 2026-09-25 the main maintainer closed the "when is 3.0 stable?" issue: "The 3.x line has now been released: the repository contains stable v3.1.x tags" [gh issue 9555]. A git tag `v3.1.3` exists, but npm only has `3.1.3-0` and `3.1.3-1` [gh], [npm].
- Users in that thread: "现在还在beta，不敢用在生产上" (2026-04-10) and "烂尾了吗？" (2026-06-10).
- v3 ships only the single package, and Umi users must upgrade to ≥ 4.6.2 [gh issue 9629].
- A user reported clear slow-downs after moving to antd 6 + Pro v3 (issue 9432, 2026-02-03) [gh].

**Other maintenance signals.**
- Commits, last 12 months: chenshuai2144 379 of 625, and a "cursoragent" account 143: **one human makes half** [gh].
- Issues: 171 opened against 954 closed. **604 of those closures came in September 2026 and 198 in October; 432 of the September–October closures are "not planned"**, alongside a `docs/b22-issue-triage-2026-10-02.md` in the repository. Only 5 issues are open now [gh].
- Fewer issues are being filed each month: 26 in 2025-12 against 8 in 2026-09 [gh].

**Fit.**
- ProTable's `request` is `(params, sort, filter) => Promise<{ data, success, total }>` [S21]. It builds the search form from the columns and persists column state with `columnsState`.
- **Without Umi:** the ProLayout guideline tells you to pass `location`, and says "Forgetting to handle `menuItemRender` when using a router (like `react-router-dom`) to use `Link`" is a common mistake [S22]. So plain Vite + React Router works.
- **Chinese:** the provider falls back to zh-CN for missing keys (`getMessage(messages, id) ?? getMessage(zhCN, id)`) [gh `src/provider/intlRuntime.ts`].
- The official template, Ant Design Pro 6.0.3, uses `@ant-design/pro-components ^3.1.14-2` and still builds with `@umijs/max` [gh ant-design/ant-design-pro `package.json`].
- ProComponents has its own data cache (`swr`) next to whatever we use [npm].
- Its README itself warns of "Limited customization" and a "Learning curve" [gh].

**Weight.** antd 6 + Pro 3.1.16-0 + router + query: 90 packages (89 MIT, 1 0BSD). antd 5 + Pro 2.8.10: 116 [tree]. Pro 2.8.10 as a whole is 255 kB min+gzip excluding antd [bp].

**Exit cost.** Deeper than plain antd: column schemas (`valueType`, `valueEnum`) and the `request` contract are a Pro-specific language.

**Verdict.** The best Chinese admin kit on paper, but not as a foundation today. Because it sits on antd, option 3.3a can adopt it later, screen by screen.

### 3.4 Arco Design (ByteDance), Semi Design (Douyin), and TDesign (Tencent, added)

**Arco Design.** `@arco-design/web-react` 2.66.19 (2026-11-26), MIT ("Copyright (c) 2021 Bytedance, Inc. and its affiliates") [npm], [gh].
- Only patch releases: 11 in 12 months. Commits, last 12 months: **3 authors, lyspro 56 of 58**. Issues: 28 opened, 67 closed, **291 open** [gh].
- A maintainer on 2025-02-13: "因为业务调整确实 24 年没有人力在 arco 上" [gh issue 2926]. Another on 2026-03-30: "目前已经正常恢复维护" [gh issue 3090]. A user on 2026-05-08 called `arco-design-pro` "完全不可用了". Arco Design Pro was last pushed **2024-04-26** [gh].
- React 19 issues are still open: "有升级到react19的计划吗？" (2026-07-17), a production Modal failure under React 19 with Vite tree-shaking away the adapter (2025-05-15), and a TreeSelect "Maximum update depth" error [gh].
- Minimal install: 38 packages. Bundle: 268 kB [tree], [bp].
- **Verdict:** excluded on maintenance and React 19.

**Semi Design.** `@douyinfe/semi-ui` 2.105.2 (2026-11-24).
- The LICENSE is MIT ("Copyright (c) 2021 DouyinFE") followed by third-party MIT notices. That is why GitHub shows "NOASSERTION" [gh].
- Very active: **41** releases in 12 months, 29 authors, 450 opened / 674 closed / 67 open issues [npm], [gh].
- React 19 needs `import '@douyinfe/semi-ui/react19-adapter';` "at the very top of your entry file". One fallback "relies on React's internal Fiber structure" [S23].
- 55 languages including zh_CN, through `LocaleProvider` [S24].
- **Heavy tree: 230 packages**, because the UI package depends on Tiptap, MDX and more [tree].
- Bundlephobia's 75 kB gzip figure is implausible next to its 61.7 MB unpacked size; *not trusted*.
- I found no maintained open-source admin template for it (not searched exhaustively).
- **Verdict:** a healthy library, but the adapter and the dependency weight make it worse than antd for us.

**TDesign React (added).** `tdesign-react` 1.19.0 (2026-11-26), MIT ("Copyright (c) 2021-present TDesign"). 23 releases in 12 months. 982 stars; 54 opened / 74 closed / 108 open issues [npm], [gh].
- Small tree: 31 packages [tree].
- Its admin starter, `tdesign-react-starter`, last released **0.3.1 on 2023-01-17** [gh].
- React 19: a "Ci/react 19" pull request has been open since 2026-08-31, and a third-party summary mentions a `react-19-adapter` [gh], [S25]. **Not verified with an official statement.**
- `tdesign.tencent.com/llms.txt` exists (200).
- **Verdict:** viable as a parts box, but a smaller community than antd and no admin layer.

### 3.5 shadcn/ui-based starters ("own the code")

**What it is.**
- shadcn/ui is "a collection of beautifully-designed, accessible components": copied source, not a dependency. The CLI `shadcn` is at 4.24.1, with **67** releases in 12 months, MIT [npm], [gh].
- Its data table is "a guide on how to build your own" on TanStack Table v9, with client-side paging in the example [S26].
- **`satnaing/shadcn-admin`** (MIT, 17,149 stars, last release v2.2.1 on 2025-11-06) says of itself: "**This is not a starter project (template) though**" [gh README].
- It uses TanStack Router, TanStack Table **^8.21.3** (v9 is out), TanStack Query, react-hook-form, zod 4, zustand, axios, Radix and Tailwind 4 [gh `package.json`].
- One author makes 80 of 93 commits in 12 months [gh].

**What you get and what you maintain.**
- You get good-looking, accessible Radix-based pieces and a layout.
- You maintain about 50+ copied component files plus Tailwind, which is a second styling system next to our CSS tokens.
- There are no upstream fixes unless you re-run the CLI and merge by hand. The README lists 13 components it has modified that must be merged manually [gh README].
- Runtime set without the Tailwind build: 100 packages (96 MIT plus Unlicense `isbot`, Apache-2.0 `class-variance-authority`, ISC `lucide-react` and 0BSD `tslib`) [tree].
- Docs: `ui.shadcn.com/llms.txt` exists, and the CLI carries an MCP server (it depends on `@modelcontextprotocol/server`) [npm].

**Verdict.** A good source of patterns. As a base it combines the hand-rolled option's maintenance load with a second styling system.

### 3.6 Mantine with its table add-ons, and Material React Table

**Mantine.** `@mantine/*` 9.9.0 (2026-12-04), MIT ("Copyright (c) 2021 Vitaly Rtishchev").
- 41 releases in 12 months. Majors are close together: v7 2023-09-18, v8 2025-05-05, v9 2026-03-31. v9 requires `react ^19.2.0` [npm].
- **Commit concentration: rtivital 1,702 of 1,986 commits (86 %)**. Issues: 351 opened, 350 closed, 24 open [gh].
- **Styling is static CSS**: "Mantine no longer depends on Emotion for styles generation", and styles come from `@mantine/{package}/styles.css` [S27]. This is the most CSP-friendly of the large kits.
- Built-in strings are few. Dates use dayjs locales. Charts: `@mantine/charts` (on Recharts).
- `mantine.dev/llms.txt` exists.
- Minimal set (core, hooks, form, dates, notifications, modals, dayjs, mantine-datatable, router, query): **47 packages** (44 MIT, plus `type-fest` "(MIT OR CC0-1.0)", `tslib` 0BSD and `react-transition-group` BSD-3-Clause) [tree].
- Bundle: `@mantine/core` 200 kB [bp].

**mantine-datatable** 9.8.5 (2026-11-28), MIT, 16 releases in 12 months, **icflorescu 94 of 117 commits** [npm], [gh].
- Server paging: `page`, `onPageChange`, `totalRecords` and `recordsPerPage`. "The `records` property should only contain the records of the current page."
- Texts are props (`noRecordsText`, `paginationText`, `recordsPerPageLabel`).
- Behaviour without a total is *not documented* [S28].
- Column toggling, drag and pin persist in `localStorage` through `storeColumnsKey` [S29]. Our privacy rule would make us override that.

**mantine-react-table** 1.3.4: last stable **2023-11-06**, for Mantine 6; v2 is beta.9 from 2025-02-17; 0 PRs merged in 12 months [npm], [gh]. **Material React Table** 3.2.1: last release **2025-03-01**, MUI ≥ 6 with TanStack Table 8.20.6 pinned. Its MUI v7 support issue (#1401) has been open since 2025-04-02; a user wrote "I think this project is dead :(" on 2026-03-10; 147 issues are open and 0 PRs merged in 12 months [npm], [gh]. **Both are effectively abandoned.**

**Verdict on Mantine.** A clean fourth choice: static CSS, a small tree and good accessibility. Two single-maintainer dependencies, and three majors in 2.5 years, keep it out of the top three.

### 3.7 Baseline: TanStack Table plus our own design system (no new framework)

**Licenses.** MIT ("Copyright (c) 2016 Tanner Linsley"). `@tanstack/react-table` 9.3.1 (2026-10-12) and `@tanstack/react-query` 5.108.6 (2026-12-06) [npm]. With React Router 8.5.3 and `uqr`: **14 packages, all MIT** [tree]. Or reuse `app/web`'s own router and drop React Router.

**Maintenance (TanStack Table).**
- 11 releases in 12 months; 63 opened / 256 closed / 53 open issues.
- KevinVandy 281 of 520 commits (1 human for half) [npm], [gh].
- v8 2022-06 → **v9 2026-08-04**. v9 renames `useReactTable` to `useTable` and makes features opt-in through `tableFeatures` [npm], [S30]. Most public examples, and coding agents' habits, are still v8.

**What we would write (one time).** Reasoning by part, in lines of TSX:
- the table component (sort headers, column menu, empty, loading and error states, row actions, table semantics): about 350
- the keyset pager: about 60
- the filter bar (text, our `Select`, date range with native inputs): about 180
- accessible tabs: about 120
- layout and role-aware nav: about 150
- list and command hooks: about 200
- the command dialog on our `Modal`, `Field` and `Btn`: about 300
- formatting with `Intl` `zh-CN`: about 40
- `Can`: about 40

Total: **about 1,450**, plus tests. Strings are Chinese literals, so no i18n layer is needed at all. Image preview reuses `ImageViewer` (329 lines, exists). Charts still need a library.

**Fit, risk and exit.**
- This option fits our shape the best and carries the smallest dependency and license risk.
- Accessibility is entirely ours (keyboard paths and screen-reader labels for table, tabs and dialogs).
- There is no exit cost, because there is nothing to leave.
- **AI:** agents know TanStack well (`tanstack.com/llms.txt` exists), but our kit has no outside documentation. Agents must read our code, so it has to stay small and documented in the repository.

---

## 4. Briefly: why the remaining ones do not fit (items 8–10)

- **AdminJS** (MIT): last release 7.8.17 on 2025-07-15, 0 releases and 0 merged PRs in 12 months, 203 open issues [npm], [gh]. It bundles `react ^18.2.0` and `react-router ^6.9.0` as dependencies [npm]. Resources and actions operate on database records through adapters, with its own login and no 2FA (earlier survey §C.1). It is the opposite of "commands, not tables".
- **Payload** (MIT, 3.94.2 on 2026-11-24): an application framework on Next.js with its own schema and migrations. On an existing database it may drop the schema unless tables are declared (earlier survey §C.1, item 14). It would bring a second data layer.
- **Directus** (npm license "SEE LICENSE IN license", 12.7.0 on 2026-11-18): the "Monospace Sustainable Core License" is source-available (earlier survey §C.1, item 11). It introspects and edits the database. Its terms are not open source, so it is excluded.
- **Low-code builders.** Appsmith CE is Apache-2.0 (v2.7.3 on 2026-12-02; 4,419 open issues) [gh]. It could call our command API, but it brings its own accounts, and audit logs and custom roles are paid (earlier survey §C.1, item 7). Every screen would be a second program outside our repository and tests. Budibase (GPL-3.0 + BSL), ToolJet (AGPL-3.0) and NocoDB (Sustainable Use License) are excluded on license (earlier survey §C.2). Kottster (`@kottster/server` 3.5.1, Apache-2.0) [npm] is also a database-table panel builder. All of them read or write tables or run their own data layer, which fights the dispatcher design (foundation §2c).
- **Vue-world projects** (vben, pure-admin, Ant Design Vue Pro and others) are out: the admin is React.

---

## 5. Comparison tables

### 5.1 Health and legal

| Candidate | License (what we install) | Paid tier | Last release · cadence (12 mo) | Who funds · concentration | React 19 · pins | Minimal install | Bundle (whole, gzip) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| react-admin 5 | MIT core; 10 permissive transitive | EE 145–590 €/mo; we need none | 2026-11-13 · 19, weekly fixes | Marmelab + EE · 2 people make half | Yes · Router 6/7 only; Query 5; MUI 5–9 | 139 | 376 kB |
| ra-core + Shadcn Admin Kit | MIT | none | v2.0.0 2026-09-04 · young | Marmelab · small | Yes · Router 7; Tailwind | ~90 + Tailwind | ra-core 78 kB |
| Refine 5 | MIT | AI product is the business | 2026-04-02 · 6 | Refinedev Inc. · 1 person makes half | Yes · UI packs on antd 5, MUI 6, Mantine 5 | 192 (with antd) | core 47 kB |
| **antd 6 (parts box)** | **MIT, 76/76** | none | **2026-11-23 · 42** | **Ant Group · 4 make half, 76 authors** | **Native · no pins** | **76** | 450 kB |
| ProComponents | MIT | none | stable 2025-07-17; 3.x pre-release only · 34 pre-releases | Ant Group · 1 person makes half | 3.x only (pre-release) · antd 6 | 90 | 255 kB (2.8.10) |
| Arco | MIT | none | 2026-11-26 · 11 patches | ByteDance · 1 person (56/58) | Open React 19 bugs | 38 | 268 kB |
| Semi | MIT (+ notices) | none | 2026-11-24 · 41 | ByteDance · 2 make half | Via adapter at entry top | 230 | not trusted |
| TDesign | MIT | none | 2026-11-26 · 23 | Tencent · 2 make half | Adapter; not verified | 31 | not trusted |
| shadcn-admin (template) | MIT | none | v2.2.1 2025-11-06 | 1 person (80/93) | Yes · Table v8, TanStack Router | ~100 + Tailwind | n/a (copied code) |
| Mantine + datatable | MIT (+ CC0 option, BSD-3) | none | 2026-12-04 · 41 | Mostly 1 person (86 %) ×2 | Requires ^19.2 · none | 47 | 200 + 15 kB |
| MRT / mantine-react-table | MIT | none | 2025-03-01 / 2023-11-06 | stalled | MUI ≤ 7 / Mantine 6 | — | — |
| **Hand-rolled (TanStack)** | **MIT, 14/14** | none | 2026-10-12 · 11 | TanStack (funding not checked) · 1 person makes half | Yes · none | **14** | 31 + 13 kB |

### 5.2 Fit to our admin

| Candidate | Keyset lists | Detail + tabs | Command dialogs | zh-CN strings (who maintains) | a11y | Turning off CRUD | Exit cost (2 yrs) | AI ergonomics |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| react-admin 5 | `pageInfo` OK; page→cursor map needed | Built in (`TabbedShowLayout`) | MUI Dialog + RHF; state machine ours | **Us**: ~180 keys + MUI locale; only community v4 pack | Strong (MUI) | Per screen + privacy defaults to flip | Screens + adapter + providers + routing | Compact modules; no llms.txt; v4/Datagrid confusion |
| ra-core + Shadcn Admin Kit | Same as above | Owned copy | Owned copy | Us (same keys) | Good (Base UI) | Same | Screens + adapter; UI is ours | Young; Tailwind; little training data |
| Refine | Page-based `useTable` | Build or pack | Ours | Us; English defaults | Pack-dependent | Per resource | Like react-admin | Hook shapes changed in v5; no llms.txt |
| **antd 6 + own kit** | **Native: we draw prev/next** | `Descriptions` + `Tabs` | `Modal` + `Form` rules; state machine ours | **antd team (zh_CN in repo)** | Weaker (61 open matches) | **Nothing to turn off** | Screen markup only | **Best: llms.txt, llms-full, official MCP with version pin** |
| ProComponents | `request` expects `total`; override | `ProDescriptions` | `ModalForm` | Pro team, zh-CN fallback | antd-level | Nothing (opt-in editing) | Pro schema DSL is deep | Dense prop DSL; README warns of learning curve |
| Semi / TDesign | Native-ish | Yes | Yes | In repo | Semi has an a11y wiki; TDesign not checked | Nothing | Screen markup | Smaller corpus |
| Mantine + datatable | Needs `totalRecords`; no-total behaviour undocumented | Tabs + own layout | `Modal` + `@mantine/form` | Us (few strings) | Good (2 open matches) | Nothing; column prefs go to `localStorage` | Screen markup | llms.txt for both |
| **Hand-rolled** | **Native** | Ours (~120 lines of tabs) | Ours on existing `Modal` | **Us, but trivial: no i18n layer** | **Ours to build** | Nothing | None | Agents know TanStack; v9 is new; our kit needs its own docs |

---

## 6. Worked micro-example: the 邀请码 module

The task: a list with filters (状态: 可用 / 已用完 / 已过期 / 已撤销; 创建时间 range; hash prefix), a detail page (summary, 使用记录 tab, 操作记录 tab only with `audit.read`), and a 撤销 dialog. The dialog has a reason category, an optional 工单号, the consequence text 「撤销后这个码不能再用于注册，已注册的账号不受影响。」 and a receipt.

**One-time kit in each option, before the first module** (my estimates; the reasoning is in §3):

| Option | What we write once | Lines (est.) |
| --- | --- | --- |
| antd 6 | Layout + Menu with role filtering (120); list hook with cursor stack, in memory only (120); `KeysetTable` on antd `Table` (100); filter-form helper (80); `DetailPage` = `Descriptions` + `Tabs` with permission-gated, lazily queried tabs (100); `CommandDialog` (300); `Can` (40); formatters (40); API client (80) | **~980** |
| react-admin | Data-provider adapter with page→cursor map, resource allow-list and command method (250); `authProvider` with `canAccess` → our permissions and cache clearing (120); zh-CN messages: ~180 keys, plus MUI and date-picker locales (220); `CommandDialog` on MUI (300); custom menu and theme (100) | **~990** |
| Hand-rolled | Table (350), pager (60), filter bar (180), tabs (120), layout (150), hooks (200), `CommandDialog` (300), `Can` and formatters (80) | **~1,450** |

**The module itself:**

| | antd 6 + own kit | react-admin 5 | Hand-rolled |
| --- | --- | --- | --- |
| Files | `invites/list.tsx`, `invites/detail.tsx`, `invites/revoke.tsx`, one route + menu line | `InviteList.tsx`, `InviteShow.tsx`, `RevokeInviteButton.tsx`, a `<Resource>` line, adapter allow-list entries, zh labels | same three files + one route line |
| Lines (est.) | list ≈ 90 (filter form fields, columns, `Tag` for state, row actions); detail ≈ 90 (`Descriptions` + uses table + audit tab); revoke ≈ 40 (a `CommandDialog` config: command name, input, reasons, consequence, which queries to refresh); route ≈ 10 → **≈ 230** | list ≈ 70 (`List` with three filter inputs, `exporter={false}`, `DataTable` with `bulkActionButtons={false}`); show ≈ 80 (`TabbedShowLayout`, `ReferenceManyField` for uses, a `useCanAccess` guard on the audit tab); button ≈ 45; resource, adapter and labels ≈ 35 → **≈ 230** | list ≈ 100 (column defs, filter config); detail ≈ 90; revoke ≈ 40; route ≈ 10 → **≈ 240** |
| Concepts a newcomer must learn | antd `Table`, `Form`, `Descriptions`, `Tabs`, `Modal`; TanStack Query (`useQuery`, invalidate); our kit's 5 pieces → **~8, all but our kit in public docs** | `Admin`/`Resource`; the data-provider contract and our cursor convention; `List`, filter inputs, `DataTable`, fields; `Show`, `TabbedShowLayout`, `ReferenceManyField`; record context; `useCanAccess`/`authProvider`; i18n keys; MUI `sx`; the store → **~11** | TanStack Table (column defs, v9 features, manual sort); TanStack Query; our kit's ~8 pieces → **~10, most only in our code** |

The per-module cost is essentially the same. The command dialog, the part that carries our rules, is ours in every column. The real differences are the one-time kit and how many outside concepts a coding agent must get right.

---

## 7. Risk table: what could force a rebuild

| Candidate | License change | Abandonment | A major rewrite upstream | Our architecture fighting it | What it would force |
| --- | --- | --- | --- | --- | --- |
| react-admin | None seen: MIT core since 2016, paid modules kept separate [gh], [S1] | Low: weekly releases, a company product [S2] | v6 not announced; v4→v5 was "about 2 days" for 50k lines [S3] | **Medium**: page numbers vs keyset, CRUD and persistence defaults to switch off, Router 7 pin, Chinese pack ours | A router or major bump touches every screen; leaving rewrites screens + adapter |
| antd 6 | None: MIT since 2015 [gh] | Very low: 76 authors, Ant Group | Majors about every 3 years; v5→v6 needed no patch package [S15]; v5 maintained 1 year [S16] | **Low**: it is only parts; CSS-in-JS needs `'unsafe-inline'` or a nonce | A major means re-checking screens, not re-architecting |
| ProComponents | None: MIT | **Medium–high**: 1 main maintainer, 16 months of pre-releases, a 604-issue triage sweep [npm], [gh] | **Already happening**: 2→3 for antd 6 (single package, Umi ≥ 4.6.2) [gh] | Medium: assumes `total`; its own `swr` cache | Only screens built with Pro; keep it optional |
| Refine | None: MIT | **High**: the company's product focus moved; integrations lag 1–4 majors [S10], [npm] | v4→v5 changed hook shapes [S13] | Medium | Most of the UI layer |
| Arco | None | **High**: no staff in 2024 by its own account [gh] | — | React 19 bugs open | Everything |
| Semi | None | Low | Adapter relies on Fiber internals for one case [S23] | Medium: 230 packages | Screens |
| Mantine + datatable | None | Medium: one main author each (86 %, 80 %) [gh] | Three majors in 2.5 years [npm] | Low: column prefs in `localStorage` to override | Screens at each major |
| MRT / mantine-react-table | None | **Already stalled** [npm], [gh] | — | — | Excluded |
| Hand-rolled | Ours | Ours (TanStack has 1 main author) | TanStack Table v9 just happened, after 4 years of v8 [npm] | **None** | Our time; accessibility gaps are ours |
| Already on non-open terms (excluded) | Directus (MSCL), NocoDB (Sustainable Use), Budibase (GPL + BSL); when each switched was not re-verified today | | | | earlier survey §C.2 |

---

## 8. Recommendation

**Ranking for this product:**

1. **Ant Design 6 as a component library, plus TanStack Query and a thin admin kit of our own (~1,000 lines). No ProComponents and no Umi for now.**
   - It matches the decided architecture best. Commands, not CRUD, mean a parts box loses nothing a framework would give us, and it imposes no page-number model, URL-sync or `localStorage` defaults to undo.
   - It is the only large option whose **Simplified Chinese** strings and date and number formats come from the library's own native-speaking team.
   - It has the strongest maintenance signals in the field: 42 releases, 76 authors and Ant Group.
   - It installs a small, **all-MIT** tree (76 packages).
   - It has the best tooling for coding agents: llms.txt, llms-full and an official MCP server with version pinning.
   - Costs to accept: weaker accessibility, a large library and runtime CSS-in-JS.
2. **react-admin 5, MIT core, through the foundation's adapter.** Still a sound choice if we want a framework that dictates each module's shape. The comparison adds these costs to the budget:
   - owning a zh-CN pack (about 180 keys plus the MUI and date-picker locales), because the only Chinese pack targets v4 and is stale;
   - a page→cursor adapter;
   - per-screen switches for CRUD, export, bulk actions and persistence;
   - the React Router 7 pin (the v8 support PR has been pending since June);
   - 139 packages instead of 76.
   Within the same family, ra-core with Shadcn Admin Kit exists, but it is young and brings Tailwind.
3. **Hand-rolled on TanStack Table inside our own design system.**
   - The smallest dependency surface (14 packages, all MIT), no exit cost, and the same look as the product. It reuses `Modal`, `Field`, `Select`, `Toast`, `KV` and `ImageViewer`.
   - It costs about 450 more lines of kit than option 1, plus accessibility work that antd or MUI would otherwise carry.
   - Agents must learn our kit from our code.

Close fourth: **Mantine 9 with mantine-datatable** (static CSS, 47 packages, good accessibility), held back by two single-maintainer dependencies and frequent majors.

**Where this disagrees with earlier work.**
- The earlier survey's recommendation D, a small `/admin` inside the user app, was already overturned by the foundation's separate-origin decision.
- The foundation's §2b says "Hand-rolling ~20 modules would mean re-writing react-admin". That holds for react-admin's create, edit and relation machinery, but we switch that machinery off. What remains to re-create (list shell, detail shell, layout) is about 1,000 lines with antd parts and about 1,450 from scratch (§6). Per-module cost is the same in all three (§6).
- So react-admin's advantage for this shape is smaller than the foundation assumed, and its Chinese and keyset frictions are real.

**What would change the ranking.**
- **ProComponents 3 reaches npm `latest` and gains a second active maintainer.** Option 1 then adopts ProTable, ProDescriptions and ModalForm screen by screen (same antd base, no rebuild), which widens its lead.
- **A maintained react-admin zh-CN pack appears and React Router 8 support lands.** The gap to react-admin narrows; it could move to first if we also wanted its structure for a larger team.
- **An operator who relies on a screen reader, or a public-sector style accessibility requirement.** react-admin (MUI), or a hand-rolled kit on React Aria Components (Apache-2.0, localized strings for "30+ languages" including zh-CN, tested with VoiceOver, JAWS, NVDA and TalkBack [S31]), moves up.
- **A rule that the admin CSP must drop `style-src 'unsafe-inline'`.** Mantine or hand-rolled (static CSS) move up; antd and MUI need nonce plumbing ([S19] for antd).
- **The admin should share the product's look and dependency list.** Hand-rolled moves to first.
- **Many future modules turn out to be plain configuration forms.** react-admin gains a little; even then, commands, not edits, apply.

**If the owner accepts option 1**, only these parts of the foundation change:
- §2b (the screen kit and the adapter wording);
- §4.2 (the dependency list in §9 below);
- task A4 (an antd kit instead of the react-admin adapter);
- the risk line "react-admin moves at its own pace".

The vertical slice A stays the same in spirit: one Chinese 邀请码 screen with `invite.revoke`, end to end, which also measures the real tree-shaken bundle.

---

## 9. Dependencies to approve: top two (and the baseline, for reference)

All versions are exact, from `npm view` on 2026-12-06. The admin app also needs `react` / `react-dom` 19.3.1 (MIT) and the build and test tools at `app/web`'s versions.

**Option 1 — Ant Design 6 + own kit**

| Package | Version | License (npm `license`) |
| --- | --- | --- |
| `antd` | 6.7.2 | MIT |
| `@ant-design/icons` (direct, for menu and button icons) | 6.3.4 | MIT |
| `dayjs` (direct, for the `zh-cn` locale import; already an antd dependency) | 1.11.23 | MIT |
| `@tanstack/react-query` | 5.108.6 | MIT |
| `react-router` (or reuse `app/web`'s own router and drop it) | 8.5.3 | MIT |
| `uqr` (enrolment QR, from the foundation) | 0.1.3 | MIT |

Resolved tree: **76 packages, all MIT** [tree]. Besides the six above, `react` and `react-dom`, it contains: the `@ant-design/*` packages (colors, cssinjs 2.1.2 and 2.2.0, cssinjs-utils, fast-color, icons, icons-svg, react-slick); `@babel/runtime` 7.29.17 and 8.1.5; `@emotion/hash`, `@emotion/unitless`; 43 `@rc-component/*` packages; `@remix-run/route-pattern`, `@tanstack/query-core`, `clsx`, `compute-scroll-into-view`, `cookie-es`, `csstype`, `is-mobile`, `json2mq`, `react-is`, `scheduler`, `scroll-into-view-if-needed`, `string-convert`, `stylis` and `throttle-debounce`. A chart library is a separate approval at B5: `recharts` 3.11.3 (MIT), `@ant-design/plots` 2.6.8 (MIT) or `echarts` 6.1.0 (Apache-2.0).

**Option 2 — react-admin 5** (the foundation §4.2 list, re-checked)

| Package | Version | License |
| --- | --- | --- |
| `react-admin` | 5.15.7 | MIT |
| `@mui/material`, `@mui/icons-material` | 9.6.0 | MIT |
| `@emotion/react` | 11.14.0 | MIT |
| `@emotion/styled` | 11.14.1 | MIT |
| `react-router`, `react-router-dom` | 7.18.7 (react-admin accepts `^6.28.1 \|\| ^7.1.1`) | MIT |
| `@tanstack/react-query` | 5.108.6 | MIT |
| `react-hook-form` | 7.93.0 | MIT |
| `uqr` | 0.1.3 | MIT |

Resolved tree: **139 packages**: 129 MIT, plus `dompurify` 3.5.1 "(MPL-2.0 OR Apache-2.0)", `jsonexport` 3.2.0 (Apache-2.0), `hoist-non-react-statics` 3.3.2, `react-transition-group` 4.4.5 and `source-map` 0.5.7 (BSD-3-Clause), `node-polyglot` 2.6.0 (BSD-2-Clause), `css-mediaquery` 0.1.2 (BSD), `yaml` 1.10.3 and `picocolors` 1.1.1 (ISC), and `tslib` 2.9.1 (0BSD) [tree]. This matches the foundation's count.

**Baseline (option 3), for reference:** `@tanstack/react-table` 9.3.1, `@tanstack/react-query` 5.108.6, `react-router` 8.5.3 (optional) and `uqr` 0.1.3. **14 packages, all MIT** [tree].

---

## 10. What I could not verify

- **Tree-shaken bundle sizes** for our actual subset of any library. Bundlephobia measures whole packages. The Semi (75 kB) and TDesign (49 kB) gzip figures look implausible against their 61.7 MB and 54.6 MB unpacked sizes, and are not used.
- **TDesign's official React 19 statement.** Only an open CI pull request and a third-party summary were found [S25].
- **The license of react-admin Enterprise modules** in a closed-source product: the vendor page names no license [S1]. Irrelevant, since we use none.
- **The real lockfile.** The trees here come from registry metadata by script (§2). Task A's `npm install --package-lock-only` remains the authority.
- **How Mantine and TanStack are funded.** Not checked.
- **mantine-datatable without `totalRecords`.** Its footer behaviour is undocumented.
- **ProComponents' "stable v3.1.x tags"** exist in git (v3.1.3) but not on npm as stable versions. Why that is so was not explained in the sources read.
- **Accessibility comparisons.** These rest on issue searches (keyword matches), not on audits.
- **Per-module line counts.** These are estimates with the reasoning shown, not measurements. A one-day spike in slice A, building 邀请码 in options 1 and 2, would measure them.

---

## Sources (all read 2026-12-06)

- [S1] react-admin Enterprise Edition — https://react-admin-ee.marmelab.com/
- [S2] React-Admin: February 2026 Update — https://marmelab.com/blog/2026/02/26/react-admin-february-2026-update.html
- [S3] Introducing React-Admin V5 — https://marmelab.com/blog/2024/06/20/react-admin-v5.html
- [S4] React-Admin: May 2025 Update — https://marmelab.com/blog/2025/05/21/react-admin-may-2025-update.html
- [S5] Writing a Data Provider (partial pagination) — https://marmelab.com/react-admin/DataProviderWriting.html
- [S6] Translation locales — https://marmelab.com/react-admin/TranslationLocales.html
- [S7] Key Concepts / Architecture — https://marmelab.com/react-admin/Architecture.html
- [S8] ra-core — https://marmelab.com/ra-core/
- [S9] Shadcn Admin Kit README — https://github.com/marmelab/shadcn-admin-kit
- [S10] refine.dev home page — https://refine.dev/
- [S11] Refine Core, shadcn/ui integration — https://refine.dev/core/docs/ui-integrations/shadcn/introduction/ (and https://refine.dev/core/)
- [S12] `@refinedev/core` 5.0.12 README — https://unpkg.com/@refinedev/core@5.0.12/README.md
- [S13] Refine v5 announcement (2025-09-18) — https://refine.dev/blog/refine-v5-announcement
- [S14] Refine i18n provider — https://refine.dev/core/docs/i18n/i18n-provider/
- [S15] antd migration to v6 — https://ant.design/docs/react/migration-v6.md
- [S16] "Ant Design 6.0 is released" (2025-11-24) — https://dev.to/zombiej/ant-design-60-is-released-bfa
- [S17] antd Table — https://ant.design/components/table
- [S18] antd Image — https://ant.design/components/image
- [S19] antd ConfigProvider (`csp`, `locale`) — https://ant.design/components/config-provider
- [S20] antd MCP / CLI — https://ant.design/docs/react/mcp.md (index: https://ant.design/llms.txt)
- [S21] ProTable guideline — https://github.com/ant-design/pro-components/blob/master/guidelines/components/pro-table.md
- [S22] ProLayout guideline — https://github.com/ant-design/pro-components/blob/master/guidelines/components/pro-layout.md
- [S23] Semi React 19 adaptation — https://cdn.jsdelivr.net/npm/@douyinfe/semi-ui@2.105.2/content/ecosystem/react19/index-en-US.md
- [S24] Semi locale — https://cdn.jsdelivr.net/npm/@douyinfe/semi-ui@2.105.2/content/other/locale/index-en-US.md
- [S25] TDesign React (third-party summary) — https://deepwiki.com/Tencent/tdesign-react ; PR https://github.com/Tencent/tdesign-react/pull/4370
- [S26] shadcn/ui Data Table — https://ui.shadcn.com/docs/components/data-table
- [S27] Mantine 7.0.0 changelog — https://mantine.dev/changelog/7-0-0/
- [S28] mantine-datatable pagination — https://icflorescu.github.io/mantine-datatable/examples/pagination/
- [S29] mantine-datatable llms.txt — https://icflorescu.github.io/mantine-datatable/llms.txt
- [S30] TanStack Table v9 migration — https://tanstack.com/table/latest/docs/framework/react/guide/migrating
- [S31] React Aria quality (i18n, screen readers) — https://react-aria.adobe.com/quality
- GitHub issues cited by number: react-admin [11289](https://github.com/marmelab/react-admin/issues/11289); pro-components [9555](https://github.com/ant-design/pro-components/issues/9555), [9629](https://github.com/ant-design/pro-components/issues/9629), [9432](https://github.com/ant-design/pro-components/issues/9432); antd [31012](https://github.com/ant-design/ant-design/issues/31012), [13098](https://github.com/ant-design/ant-design/issues/13098); arco [2926](https://github.com/arco-design/arco-design/issues/2926), [3090](https://github.com/arco-design/arco-design/issues/3090), [3195](https://github.com/arco-design/arco-design/issues/3195), [2993](https://github.com/arco-design/arco-design/issues/2993); material-react-table [1401](https://github.com/KevinVandy/material-react-table/issues/1401).
- Repository files read through the GitHub API: the LICENSE files of all repositories named in §3; `satnaing/shadcn-admin` README and `package.json`; `ant-design/ant-design-pro` `package.json`; `ant-design/pro-components` README, tags and `src/provider/intl*.ts`; `marmelab/shadcn-admin-kit` README and `package.json`; `haxqer/ra-language-chinese`.
- Package files read through unpkg: `ra-language-english@5.15.7/src/index.ts` (message keys), `antd@6.7.2/es/locale/zh_CN.js`.
- Probed for `llms.txt` (HTTP status on 2026-12-06): ant.design 200 (and llms-full.txt 200), ui.shadcn.com 200, mantine.dev 200, tanstack.com 200, tdesign.tencent.com 200, react-spectrum.adobe.com 200, mantine-datatable 200; marmelab.com/react-admin, /ra-core and /shadcn-admin-kit 404; refine.dev and refine.dev/core 404; procomponents.ant.design 404; semi.design and arco.design returned their HTML app, not an llms.txt.
