# 后台（app/admin）要装的依赖：Ant Design 6 方案的完整清单

2026-12-08。这份清单是**没有安装任何东西**算出来的：只让 npm 在一个临时文件夹里写出"将来会装哪些包"的清单文件（`package-lock.json`），然后逐个核对。决定见 `docs/design/2026-12-07-admin-foundation.md` 的 Revision 3；比较见 `docs/research/2026-12-08-admin-ui-frameworks-compared.md`。

## 给主人看的

**要装什么。** 后台真正用到的只有 4 个：

| 名字 | 版本 | 用来做什么 | 许可证 |
| --- | --- | --- | --- |
| `antd`（Ant Design） | 6.7.3 | 后台的现成零件：表格、表单、弹窗、菜单、标签页、图片预览、二维码，自带中文 | MIT |
| `@tanstack/react-query` | 5.108.7 | 向服务器取数据、记住取过的数据、出错重试、改完后刷新列表 | MIT |
| `react` | 19.3.1 | 画界面的底层，和现在的网页端同一个版本 | MIT |
| `react-dom` | 19.3.1 | 同上，负责把界面放进浏览器 | MIT |

另外还有 8 个开发工具（打包用的 vite、测试用的 vitest、查错用的 eslint 等），和网页端现在用的**同款同版本**，只在开发和打包时用，不会发到浏览器里。

**一共多少个包。** 发到浏览器里的部分一共 **75 个**（其中有一个小包因为放在不同位置出现了 5 次，按"名字＋版本"去重是 71 个）。它们几乎都是 Ant Design 团队自己拆出来的小零件。开发工具另有 312 个，和网页端已经装过的基本是同一批。

**许可证能不能商用。** 发到浏览器的 75 个**全部是 MIT**：可以商用、可以不公开我们自己的代码，只要求在"第三方声明"里保留它们的版权说明。**没有** GPL、AGPL、LGPL、SSPL 这类会要求公开代码的许可证，也没有"见许可证文件"这种说不清的条款。开发工具里有一些 Apache、BSD、ISC、MPL 等许可证，也都允许商用，而且它们不进入产品。已知安全漏洞：**0 个**。

**需要留意的：**
1. **两个主要的包刚发布。** antd 6.7.3 是 12 月 7 日发布的，react-query 5.108.7 是今天（12 月 8 日）发布的；整套里有 17 个包是最近 7 天内发布的。新版本偶尔会在发布后几天内被发现问题或被撤回。真正安装前会再查一次有没有被撤回、有没有漏洞；如果想更稳，12 月 15 日之后再装，那时所有包都已发布满一周。
2. **比原计划少装了东西。** 不再单独装画二维码的 `uqr`，因为 Ant Design 自带二维码零件，就在浏览器里画，不经过任何外部服务。也不装 `react-router`：后台和网页端一样，用我们自己的小段代码切换页面。图标和日期这两个包 Ant Design 已经自带，算在 75 个里面，不另外加。
3. **查错工具 eslint 9.39.5 被 npm 标成"不再维护的版本"。** 网页端现在用的也是这个版本，它只在开发时用，不影响产品。以后网页端和后台一起升级。
4. **Ant Design 比较大**（整套压缩后约 450 KB），但后台只有运营人员用，可以接受；做好第一个界面时会量一下真实大小。
5. 发到浏览器的这部分里，**没有任何"安装时会自动运行的程序"**。开发工具里只有一个（fsevents），而它只会装在苹果电脑上。

---

## 1. Method

- 2026-12-08, Node 26.10.0, npm 11.19.1, registry `registry.npmjs.org`.
- In an empty scratch folder: the `package.json` in `admin-deps-antd6/`, then `npm install --package-lock-only --ignore-scripts --cache ./npmcache`. This wrote only `package-lock.json` (lockfileVersion 3): no `node_modules`, nothing global, and the npm cache stayed in that folder and was deleted afterwards.
- **Production** means lockfile entries without the `dev` flag: what the browser bundle can draw from. **Dev** means the build, test and lint tools.
- Licenses come from each lockfile entry's `license` field. All 387 entries have one, so the `npm view <name>@<version> license` fallback was never needed.
- Publish dates come from `npm view <name> time`. Maintainers come from `npm view <name> maintainers`. Weekly downloads come from `https://api.npmjs.org/downloads/point/last-week/<name>`. Known vulnerabilities come from `npm audit --package-lock-only`.
- All 387 entries resolve to `registry.npmjs.org` and carry a sha512 `integrity`.

## 2. Direct dependencies, and why each is there

**Runtime (`dependencies`, exact pins)**

| Package | Version | Why |
| --- | --- | --- |
| `antd` | 6.7.3 (`latest` tag) | The component box chosen in Revision 3. It needs `react` and `react-dom` ≥ 18 and pins nothing else. |
| `@tanstack/react-query` | 5.108.7 (`latest` tag) | The data layer: queries, cache, retries and invalidation after a command. Its `@types/react` peer is optional, so it is not installed. |
| `react`, `react-dom` | 19.3.1 | The same as `app/web`. |

**Dev (`devDependencies`, exactly `app/web`'s versions):** `@vitejs/plugin-react` 6.3.0, `vite` 8.3.8, `vitest` 5.1.0, `eslint` 9.39.5, `eslint-plugin-react` 7.37.5, `globals` 17.14.0, `jsdom` 31.0.1, `@testing-library/react` 16.3.3. `app/web` lists `vite` and its plugin under `dependencies`. Here they are dev tools, because nothing of them ships. The Docker web stage runs a plain `npm ci`, so an admin stage built the same way still gets them. `@playwright/test` is left out until the admin has an end-to-end test; it would then come in at `app/web`'s 1.63.0.

**Considered and not declared:**
- **`@ant-design/icons`**: antd depends on it (`^6.3.4`, which resolves to 6.3.4), so it is already in the tree. If our menu or buttons import icons, we add `"@ant-design/icons": "6.3.4"`. It resolves to the same entry, so the package set stays the same.
- **`dayjs`**: a regular dependency of antd (`^1.11.11`, which resolves to 1.11.23), not a peer. The same rule applies if a screen imports `dayjs/locale/zh-cn` for `DatePicker`.
- **`uqr`**: antd 6 has its own `QRCode` component. It is built on `@rc-component/qrcode` 2.0.0, whose only dependency is `@babel/runtime`, and it draws to a canvas or an SVG in the page. The `otpauth://` enrolment URI never leaves the browser. Do not set the component's `icon` prop, because that loads an image URL. If `uqr` is still wanted, it adds 1 package: 0.1.3, MIT, no dependencies.
- **`react-router`**: `app/web` routes with its own small router (`src/auth/router.js`, `src/state/appHistory.js`), and the admin has a handful of screens. The comparison already listed the router as optional. Adding React Router 8 later is a separate approval: by the comparison's tree, about 3 more packages, all MIT.

## 3. Checks

| Check | Result |
| --- | --- |
| Production entries | **75** (71 unique `name@version`; `@babel/runtime` 8.1.5 sits nested under 5 `@rc-component/*` packages) |
| Production licenses | **MIT: 75** |
| Production packages that are not MIT | none |
| GPL / AGPL / LGPL / SSPL / "SEE LICENSE IN …" / missing license | none in production or in dev |
| Install scripts (`hasInstallScript`) | production: none. Dev: `fsevents` 2.3.3, which is optional and macOS-only (`os: darwin`), so it is never installed on Windows or in the Linux image |
| Deprecated | production: none. Dev: `eslint` 9.39.5, "This version is no longer supported. Please see https://eslint.org/version-support for other options." `app/web`'s lockfile carries the same flag |
| Known vulnerabilities (`npm audit --package-lock-only`) | 0 (with and without dev) |
| Two versions of one package | `@babel/runtime` 7.29.17 (antd and most components) and 8.1.5 (5 components). Both MIT; duplication only |
| Dev entries | **312**: MIT 261, Apache-2.0 17, MPL-2.0 12, BSD-2-Clause 8, ISC 8, BSD-3-Clause 3, Python-2.0 1, BlueOak-1.0.0 1, 0BSD 1. 28 of them are platform-specific binaries, and only the matching one installs. 295 of the 312 are the same `name@version` as in `app/web`'s lockfile; the other 17 are newer patch releases of the same tools' dependencies |
| Registry, integrity | all `registry.npmjs.org`, all with sha512 |

**Dev, not MIT (build and test machines only, never shipped):**
- MPL-2.0: `lightningcss` 1.33.0 and its 11 platform binaries. This is Vite's CSS tool. MPL-2.0 is a file-level copyleft: it only requires sharing changes to its own files, and only when those files are distributed. We distribute neither the tool nor changes to it. `app/web` already uses it.
- Apache-2.0: `@eslint/config-array`, `@eslint/config-helpers`, `@eslint/core`, `@eslint/object-schema`, `@eslint/plugin-kit`, `@humanfs/core`, `@humanfs/node`, `@humanfs/types`, `@humanwhocodes/module-importer`, `@humanwhocodes/retry`, `eslint-visitor-keys` (4.2.1 and a nested 3.4.3), `aria-query`, `detect-libc`, `doctrine`, `expect-type`, `xml-name-validator`.
- BSD-2-Clause: `entities`, `eslint-scope`, `espree`, `esrecurse`, `estraverse`, `esutils`, `uri-js`, `webidl-conversions`. BSD-3-Clause: `esquery`, `source-map-js`, `tough-cookie`.
- ISC: `flatted`, `glob-parent`, `isexe`, `minimatch`, `picocolors`, `saxes`, `semver`, `which`.
- Python-2.0: `argparse` 2.0.1 (permissive). BlueOak-1.0.0: `lru-cache` 11.5.4 (permissive). 0BSD: `tslib` 2.9.1.

**Release and maintenance facts**

| | `antd` | `@tanstack/react-query` |
| --- | --- | --- |
| Pinned version, published | 6.7.3, 2026-12-07 08:36 UTC | 5.108.7, 2026-12-08 08:32 UTC |
| Releases before it | 6.7.2 (11-23), 6.7.1 (11-16), 6.7.0 (11-04) | 5.108.6 (12-06), 5.108.5 (12-05), 5.108.4 (11-23) |
| Maintainers listed on npm | 7 | 3 |
| Weekly downloads (2026-12-01 to 12-07) | 5,846,296 | 98,326,158 |

**Freshness.** 17 of the 71 unique packages were published in the 7 days before this check: `@tanstack/react-query` and `@tanstack/query-core` 5.108.7 (12-08), `antd` 6.7.3 (12-07), `@rc-component/listy` 1.5.0 (12-05), `@rc-component/async-validator` 6.0.1, `@rc-component/overflow` 1.0.2 and `@ant-design/cssinjs-utils` 2.1.3 (12-03), and `@babel/runtime` 7.29.17 and 8.1.5, `@rc-component/input-number`, `drawer`, `virtual-list`, `tooltip`, `table`, `switch`, `rate` and `dropdown` (12-02). This is the antd team's normal weekly cadence, not a sign of trouble. But a compromised publish is usually caught within days. From 2026-12-15 every package in this tree is at least 7 days old.

## 4. Rules for the install

1. Copy `docs/research/admin-deps-antd6/package.json` and `package-lock.json` into `app/admin/`. Check `sha256` against the values below, then run `npm ci` there. `npm ci` installs exactly this lockfile, or fails.
2. Right before `npm ci`, re-run `npm audit --package-lock-only` and `npm view antd@6.7.3 deprecated` / `npm view @tanstack/react-query@5.108.7 deprecated`. If anything is flagged, re-resolve and re-run these checks; do not edit the lockfile by hand.
3. Adding `@ant-design/icons` 6.3.4 or `dayjs` 1.11.23 as direct dependencies later leaves the package set unchanged and needs no new approval. Any other new package does need one.
4. The 75 production packages' notices go into `THIRD-PARTY-NOTICES.md` (all MIT: name, copyright line, license text).

**Hashes of the files in `docs/research/admin-deps-antd6/`** (LF line endings, which `.gitattributes` keeps):
- `package-lock.json` — sha256 `8088762e121a04300df2062add068bdf4987d09f01d55983f129242c2b871ac5`
- `package.json` — sha256 `a8745ac0ce4f59f9e9b003534a85fb386834fd2b4eb9a0d4424a9c44879f8cf8`

## 5. Full production tree (75 entries)

`a › b` means `b` nested under `a`'s own `node_modules`.

| # | Package (path in node_modules) | Version | License | Published (UTC) |
| ---: | --- | --- | --- | --- |
| 1 | `@ant-design/colors` | 8.0.1 | MIT | 2026-01-05 |
| 2 | `@ant-design/cssinjs` | 2.1.2 | MIT | 2026-03-04 |
| 3 | `@ant-design/cssinjs-utils` | 2.1.3 | MIT | 2026-12-03 |
| 4 | `@ant-design/fast-color` | 3.0.1 | MIT | 2026-01-26 |
| 5 | `@ant-design/icons` | 6.3.4 | MIT | 2026-08-31 |
| 6 | `@ant-design/icons-svg` | 4.6.0 | MIT | 2026-08-31 |
| 7 | `@ant-design/react-slick` | 2.0.0 | MIT | 2025-12-04 |
| 8 | `@babel/runtime` | 7.29.17 | MIT | 2026-12-02 |
| 9 | `@emotion/hash` | 0.8.0 | MIT | 2020-03-02 |
| 10 | `@emotion/unitless` | 0.7.5 | MIT | 2019-12-22 |
| 11 | `@rc-component/async-validator` | 6.0.1 | MIT | 2026-12-03 |
| 12 | `@rc-component/async-validator › @babel/runtime` | 8.1.5 | MIT | 2026-12-02 |
| 13 | `@rc-component/cascader` | 1.26.0 | MIT | 2026-10-13 |
| 14 | `@rc-component/checkbox` | 2.0.0 | MIT | 2026-01-29 |
| 15 | `@rc-component/collapse` | 1.3.0 | MIT | 2026-11-02 |
| 16 | `@rc-component/collapse › @babel/runtime` | 8.1.5 | MIT | 2026-12-02 |
| 17 | `@rc-component/color-picker` | 3.1.1 | MIT | 2026-02-27 |
| 18 | `@rc-component/context` | 2.0.2 | MIT | 2026-06-05 |
| 19 | `@rc-component/dialog` | 1.10.0 | MIT | 2026-06-05 |
| 20 | `@rc-component/drawer` | 1.4.4 | MIT | 2026-12-02 |
| 21 | `@rc-component/dropdown` | 2.0.2 | MIT | 2026-12-02 |
| 22 | `@rc-component/form` | 1.8.6 | MIT | 2026-07-27 |
| 23 | `@rc-component/image` | 1.10.1 | MIT | 2026-11-24 |
| 24 | `@rc-component/input` | 1.4.2 | MIT | 2026-11-23 |
| 25 | `@rc-component/input-number` | 1.8.1 | MIT | 2026-12-02 |
| 26 | `@rc-component/listy` | 1.5.0 | MIT | 2026-12-05 |
| 27 | `@rc-component/mentions` | 1.14.1 | MIT | 2026-10-13 |
| 28 | `@rc-component/menu` | 1.6.3 | MIT | 2026-11-23 |
| 29 | `@rc-component/mini-decimal` | 1.1.4 | MIT | 2026-06-05 |
| 30 | `@rc-component/motion` | 1.4.0 | MIT | 2026-11-12 |
| 31 | `@rc-component/mutate-observer` | 2.0.2 | MIT | 2026-11-23 |
| 32 | `@rc-component/notification` | 2.1.1 | MIT | 2026-09-30 |
| 33 | `@rc-component/overflow` | 1.0.2 | MIT | 2026-12-03 |
| 34 | `@rc-component/overflow › @babel/runtime` | 8.1.5 | MIT | 2026-12-02 |
| 35 | `@rc-component/pagination` | 1.7.0 | MIT | 2026-10-22 |
| 36 | `@rc-component/picker` | 1.17.0 | MIT | 2026-11-03 |
| 37 | `@rc-component/portal` | 2.2.1 | MIT | 2026-06-05 |
| 38 | `@rc-component/progress` | 1.1.0 | MIT | 2026-10-22 |
| 39 | `@rc-component/qrcode` | 2.0.0 | MIT | 2026-06-11 |
| 40 | `@rc-component/rate` | 1.0.2 | MIT | 2026-12-02 |
| 41 | `@rc-component/resize-observer` | 1.1.2 | MIT | 2026-03-24 |
| 42 | `@rc-component/segmented` | 1.4.0 | MIT | 2026-08-18 |
| 43 | `@rc-component/segmented › @babel/runtime` | 8.1.5 | MIT | 2026-12-02 |
| 44 | `@rc-component/select` | 1.12.1 | MIT | 2026-11-24 |
| 45 | `@rc-component/slider` | 1.2.2 | MIT | 2026-11-24 |
| 46 | `@rc-component/steps` | 1.2.5 | MIT | 2026-11-25 |
| 47 | `@rc-component/switch` | 1.0.4 | MIT | 2026-12-02 |
| 48 | `@rc-component/table` | 1.12.1 | MIT | 2026-12-02 |
| 49 | `@rc-component/tabs` | 2.0.0 | MIT | 2026-09-09 |
| 50 | `@rc-component/tooltip` | 1.5.3 | MIT | 2026-12-02 |
| 51 | `@rc-component/tour` | 2.4.1 | MIT | 2026-11-23 |
| 52 | `@rc-component/tree` | 1.5.3 | MIT | 2026-09-10 |
| 53 | `@rc-component/tree-select` | 1.19.0 | MIT | 2026-10-13 |
| 54 | `@rc-component/trigger` | 3.10.1 | MIT | 2026-07-17 |
| 55 | `@rc-component/upload` | 1.1.1 | MIT | 2026-05-26 |
| 56 | `@rc-component/util` | 1.14.1 | MIT | 2026-11-05 |
| 57 | `@rc-component/virtual-list` | 1.6.1 | MIT | 2026-12-02 |
| 58 | `@rc-component/virtual-list › @babel/runtime` | 8.1.5 | MIT | 2026-12-02 |
| 59 | `@tanstack/query-core` | 5.108.7 | MIT | 2026-12-08 |
| 60 | **`@tanstack/react-query`** (direct) | 5.108.7 | MIT | 2026-12-08 |
| 61 | **`antd`** (direct) | 6.7.3 | MIT | 2026-12-07 |
| 62 | `clsx` | 2.1.1 | MIT | 2024-04-23 |
| 63 | `compute-scroll-into-view` | 3.2.2 | MIT | 2026-11-12 |
| 64 | `csstype` | 3.2.4 | MIT | 2026-11-17 |
| 65 | `dayjs` | 1.11.23 | MIT | 2026-08-17 |
| 66 | `is-mobile` | 5.0.0 | MIT | 2024-10-16 |
| 67 | `json2mq` | 0.2.0 | MIT | 2015-01-15 |
| 68 | **`react`** (direct) | 19.3.1 | MIT | 2026-10-14 |
| 69 | **`react-dom`** (direct) | 19.3.1 | MIT | 2026-10-14 |
| 70 | `react-is` | 19.3.1 | MIT | 2026-10-14 |
| 71 | `scheduler` | 0.28.0 | MIT | 2026-09-09 |
| 72 | `scroll-into-view-if-needed` | 3.2.1 | MIT | 2026-11-12 |
| 73 | `string-convert` | 0.2.1 | MIT | 2014-11-22 |
| 74 | `stylis` | 4.4.0 | MIT | 2026-04-19 |
| 75 | `throttle-debounce` | 5.0.2 | MIT | 2024-06-24 |

The dev tree's 312 entries are listed in full in `admin-deps-antd6/package-lock.json`, and its non-MIT ones are listed in §3.
