# 开源组件与许可

Haiyo 自有代码采用 MIT（见 [LICENSE](LICENSE)）。第三方组件的版权声明、许可正文和来源见 [THIRD-PARTY-LICENSES.txt](THIRD-PARTY-LICENSES.txt)。

按许可分组，同一包的相同版本只列一次。生产依赖包括间接依赖和各平台的可选包，浏览器打包时可能只用到其中一部分。仅用于开发、测试和构建的工具不计入。

| 应用 | 生产依赖（按锁文件安装位置计） |
| --- | ---: |
| app/service | 241 |
| app/web | 214 |
| app/admin | 75 |
| app/connector | 0 |
| app/dsh-plugin | 0 |

服务端用 docx 和 pdfkit 生成 Word、PDF 文件。PDF 嵌入 Noto Sans CJK 的部分字形。网页版使用 KaTeX 字体、Lucide 图标（含源自 Feather 的图标）、Lobe Icons 品牌标识和 hoshizora-design 组件。模型选择器改编自 Baby UI。各品牌商标归各自所有人所有。

DSH 插件使用宿主提供的 React。当前目录树没有 iOS 原生壳。平台包或组件未提供完整许可时，文本文件会注明来源和缺项。

依赖或资源更新后，在仓库根目录运行 `node scripts/generate-notices.mjs` 重新生成。

## (AFL-2.1 OR BSD-3-Clause)

| 包或资源 | 版本或来源 | 使用位置 |
| --- | --- | --- |
| json-schema | 0.4.0 | app/service |

## (MPL-2.0 OR Apache-2.0)

| 包或资源 | 版本或来源 | 使用位置 |
| --- | --- | --- |
| dompurify | 3.5.1 | app/web |

## 0BSD

| 包或资源 | 版本或来源 | 使用位置 |
| --- | --- | --- |
| tslib | 2.9.1 | app/service |

## Apache-2.0

| 包或资源 | 版本或来源 | 使用位置 |
| --- | --- | --- |
| @ai-sdk/anthropic | 4.0.105 | app/service |
| @ai-sdk/gateway | 4.0.146 | app/service |
| @ai-sdk/google | 4.0.121 | app/service |
| @ai-sdk/openai | 4.0.118 | app/service |
| @ai-sdk/provider | 4.0.38 | app/service |
| @ai-sdk/provider-utils | 5.0.81 | app/service |
| @aws-sdk/checksums | 3.1002.5 | app/service |
| @aws-sdk/client-s3 | 3.1169.0 | app/service |
| @aws-sdk/core | 3.981.0 | app/service |
| @aws-sdk/credential-provider-env | 3.972.84 | app/service |
| @aws-sdk/credential-provider-http | 3.972.86 | app/service |
| @aws-sdk/credential-provider-ini | 3.973.30 | app/service |
| @aws-sdk/credential-provider-login | 3.972.92 | app/service |
| @aws-sdk/credential-provider-node | 3.972.97 | app/service |
| @aws-sdk/credential-provider-process | 3.972.84 | app/service |
| @aws-sdk/credential-provider-sso | 3.973.28 | app/service |
| @aws-sdk/credential-provider-web-identity | 3.972.90 | app/service |
| @aws-sdk/lib-storage | 3.1169.0 | app/service |
| @aws-sdk/middleware-sdk-s3 | 3.972.89 | app/service |
| @aws-sdk/nested-clients | 3.998.3 | app/service |
| @aws-sdk/signature-v4-multi-region | 3.996.52 | app/service |
| @aws-sdk/token-providers | 3.1166.0 | app/service |
| @aws-sdk/types | 3.975.1 | app/service |
| @aws-sdk/xml-builder | 3.972.43 | app/service |
| @aws/lambda-invoke-store | 0.3.0 | app/service |
| @chevrotain/cst-dts-gen | 13.2.0 | app/web |
| @chevrotain/gast | 13.2.0 | app/web |
| @chevrotain/regexp-to-ast | 13.2.0 | app/web |
| @chevrotain/types | 13.2.0 | app/web |
| @chevrotain/utils | 13.2.0 | app/web |
| @img/sharp-darwin-arm64 | 0.35.6 | app/service |
| @img/sharp-darwin-x64 | 0.35.6 | app/service |
| @img/sharp-freebsd-wasm32 | 0.35.6 | app/service |
| @img/sharp-linux-arm | 0.35.6 | app/service |
| @img/sharp-linux-arm64 | 0.35.6 | app/service |
| @img/sharp-linux-ppc64 | 0.35.6 | app/service |
| @img/sharp-linux-riscv64 | 0.35.6 | app/service |
| @img/sharp-linux-s390x | 0.35.6 | app/service |
| @img/sharp-linux-x64 | 0.35.6 | app/service |
| @img/sharp-linuxmusl-arm64 | 0.35.6 | app/service |
| @img/sharp-linuxmusl-x64 | 0.35.6 | app/service |
| @img/sharp-webcontainers-wasm32 | 0.35.6 | app/service |
| @smithy/core | 3.40.0 | app/service |
| @smithy/credential-provider-imds | 4.5.2 | app/service |
| @smithy/fetch-http-handler | 5.8.1 | app/service |
| @smithy/node-http-handler | 4.14.2 | app/service |
| @smithy/signature-v4 | 5.7.5 | app/service |
| @smithy/types | 4.20.0 | app/service |
| @vercel/oidc | 3.2.0 | app/service |
| @workflow/serde | 4.1.0 | app/service |
| Baby UI Model Selector | bf18521 (licence) | app/web |
| ai | 7.0.173 | app/service |
| chevrotain | 13.2.0 | app/web |
| detect-libc | 2.1.2 | app/service |
| pdfjs-dist | 6.5.438 | app/web |
| sharp | 0.35.6 | app/service |

## Apache-2.0 AND LGPL-3.0-or-later

| 包或资源 | 版本或来源 | 使用位置 |
| --- | --- | --- |
| @img/sharp-win32-arm64 | 0.35.6 | app/service |
| @img/sharp-win32-ia32 | 0.35.6 | app/service |
| @img/sharp-win32-x64 | 0.35.6 | app/service |

## Apache-2.0 AND LGPL-3.0-or-later AND MIT

| 包或资源 | 版本或来源 | 使用位置 |
| --- | --- | --- |
| @img/sharp-wasm32 | 0.35.6 | app/service |

## BSD-2-Clause

| 包或资源 | 版本或来源 | 使用位置 |
| --- | --- | --- |
| dotenv | 18.0.10 | app/service |
| entities | 9.0.0 | app/web |

## BSD-3-Clause

| 包或资源 | 版本或来源 | 使用位置 |
| --- | --- | --- |
| d3-array | 2.12.1 | app/web |
| d3-ease | 3.0.2 | app/web |
| d3-path | 1.0.9 | app/web |
| d3-sankey | 0.12.3 | app/web |
| d3-shape | 1.3.7 | app/web |
| fast-uri | 3.1.9 | app/service |
| fast-uri | 4.2.3 | app/service |
| highlight.js | 11.11.2 | app/web |
| ieee754 | 1.2.1 | app/service |
| light-my-request | 6.8.1 | app/service |
| rw | 1.3.3 | app/web |
| secure-json-parse | 4.1.1 | app/service |

## BlueOak-1.0.0

| 包或资源 | 版本或来源 | 使用位置 |
| --- | --- | --- |
| @isaacs/nonrecursive-glob-match | 1.1.0 | app/service |
| glob | 13.0.7 | app/service |
| glob | 14.0.6 | app/service |
| lru-cache | 11.5.3 | app/service |
| minimatch | 10.2.6 | app/service |
| minimatch | 11.0.13 | app/service |
| minipass | 7.1.3 | app/service |
| path-scurry | 2.0.2 | app/service |
| path-scurry | 3.0.0 | app/service |

## EPL-2.0 OR GPL-3.0-or-later

| 包或资源 | 版本或来源 | 使用位置 |
| --- | --- | --- |
| elkjs | 0.12.2 | app/web |

## ISC

| 包或资源 | 版本或来源 | 使用位置 |
| --- | --- | --- |
| @ungap/structured-clone | 1.4.0 | app/web |
| cliui | 9.0.1 | app/service |
| d3 | 7.9.2 | app/web |
| d3-array | 3.2.5 | app/web |
| d3-axis | 3.0.1 | app/web |
| d3-brush | 3.0.1 | app/web |
| d3-chord | 3.0.2 | app/web |
| d3-color | 3.1.1 | app/web |
| d3-contour | 4.0.3 | app/web |
| d3-delaunay | 6.0.6 | app/web |
| d3-dispatch | 3.0.2 | app/web |
| d3-drag | 3.0.1 | app/web |
| d3-dsv | 3.0.2 | app/web |
| d3-fetch | 3.0.2 | app/web |
| d3-force | 3.0.1 | app/web |
| d3-format | 3.1.3 | app/web |
| d3-geo | 3.1.2 | app/web |
| d3-hierarchy | 3.1.3 | app/web |
| d3-interpolate | 3.0.2 | app/web |
| d3-path | 3.1.1 | app/web |
| d3-polygon | 3.0.2 | app/web |
| d3-quadtree | 3.0.2 | app/web |
| d3-random | 3.0.2 | app/web |
| d3-scale | 4.0.3 | app/web |
| d3-scale-chromatic | 3.1.1 | app/web |
| d3-selection | 3.0.1 | app/web |
| d3-shape | 3.2.1 | app/web |
| d3-time | 3.1.1 | app/web |
| d3-time-format | 4.1.1 | app/web |
| d3-timer | 3.0.2 | app/web |
| d3-transition | 3.0.2 | app/web |
| d3-zoom | 3.0.1 | app/web |
| delaunator | 5.1.0 | app/web |
| fastq | 1.20.3 | app/service |
| get-caller-file | 2.0.5 | app/service |
| inherits | 2.0.4 | app/service |
| internmap | 1.0.1 | app/web |
| internmap | 2.0.3 | app/web |
| lucide-react | 1.72.0 | app/web |
| once | 1.4.0 | app/service |
| pg-int8 | 1.0.1 | app/service |
| semver | 7.8.6 | app/service |
| setprototypeof | 1.2.0 | app/service |
| split2 | 4.2.0 | app/service |
| wrappy | 1.0.2 | app/service |
| y18n | 5.0.8 | app/service |
| yaml | 2.9.1 | app/service |
| yargs-parser | 22.0.0 | app/service |

## LGPL-3.0-or-later

| 包或资源 | 版本或来源 | 使用位置 |
| --- | --- | --- |
| @img/sharp-libvips-darwin-arm64 | 1.3.5 | app/service |
| @img/sharp-libvips-darwin-x64 | 1.3.5 | app/service |
| @img/sharp-libvips-linux-arm | 1.3.5 | app/service |
| @img/sharp-libvips-linux-arm64 | 1.3.5 | app/service |
| @img/sharp-libvips-linux-ppc64 | 1.3.5 | app/service |
| @img/sharp-libvips-linux-riscv64 | 1.3.5 | app/service |
| @img/sharp-libvips-linux-s390x | 1.3.5 | app/service |
| @img/sharp-libvips-linux-x64 | 1.3.5 | app/service |
| @img/sharp-libvips-linuxmusl-arm64 | 1.3.5 | app/service |
| @img/sharp-libvips-linuxmusl-x64 | 1.3.5 | app/service |

## MIT

| 包或资源 | 版本或来源 | 使用位置 |
| --- | --- | --- |
| @ant-design/colors | 8.0.1 | app/admin |
| @ant-design/cssinjs | 2.1.2 | app/admin |
| @ant-design/cssinjs-utils | 2.1.3 | app/admin |
| @ant-design/fast-color | 3.0.1 | app/admin |
| @ant-design/icons | 6.3.4 | app/admin |
| @ant-design/icons-svg | 4.6.0 | app/admin |
| @ant-design/react-slick | 2.0.0 | app/admin |
| @antfu/install-pkg | 2.1.0 | app/web |
| @babel/runtime | 7.29.17 | app/admin |
| @babel/runtime | 8.1.5 | app/admin |
| @better-auth/core | 1.7.25 | app/service |
| @better-auth/drizzle-adapter | 1.7.25 | app/service |
| @better-auth/kysely-adapter | 1.7.25 | app/service |
| @better-auth/memory-adapter | 1.7.25 | app/service |
| @better-auth/mongo-adapter | 1.7.25 | app/service |
| @better-auth/prisma-adapter | 1.7.25 | app/service |
| @better-auth/telemetry | 1.7.25 | app/service |
| @better-auth/utils | 0.5.1 | app/service |
| @better-fetch/fetch | 1.3.3 | app/service |
| @borewit/text-codec | 0.2.3 | app/service |
| @braintree/sanitize-url | 7.1.2 | app/web |
| @emnapi/runtime | 1.11.3 | app/service |
| @emotion/hash | 0.8.0 | app/admin |
| @emotion/unitless | 0.7.5 | app/admin |
| @fastify/accept-negotiator | 2.1.2 | app/service |
| @fastify/ajv-compiler | 4.0.7 | app/service |
| @fastify/busboy | 3.2.5 | app/service |
| @fastify/deepmerge | 3.2.4 | app/service |
| @fastify/error | 4.2.1 | app/service |
| @fastify/fast-json-stringify-compiler | 5.2.0 | app/service |
| @fastify/forwarded | 3.1.2 | app/service |
| @fastify/merge-json-schemas | 0.2.2 | app/service |
| @fastify/multipart | 10.1.8 | app/service |
| @fastify/proxy-addr | 5.1.3 | app/service |
| @fastify/rate-limit | 11.2.2 | app/service |
| @fastify/send | 4.2.1 | app/service |
| @fastify/static | 10.1.11 | app/service |
| @fastify/swagger | 9.9.4 | app/service |
| @fastify/websocket | 11.3.7 | app/service |
| @iconify/types | 2.0.0 | app/web |
| @iconify/utils | 3.1.8 | app/web |
| @img/colour | 1.1.0 | app/service |
| @lukeed/ms | 2.0.2 | app/service |
| @mermaid-js/parser | 2.0.1 | app/web |
| @noble/ciphers | 2.4.0 | app/service |
| @noble/hashes | 2.4.0 | app/service |
| @pinojs/redact | 0.4.0 | app/service |
| @rc-component/async-validator | 6.0.1 | app/admin |
| @rc-component/cascader | 1.26.0 | app/admin |
| @rc-component/checkbox | 2.0.0 | app/admin |
| @rc-component/collapse | 1.3.0 | app/admin |
| @rc-component/color-picker | 3.1.1 | app/admin |
| @rc-component/context | 2.0.2 | app/admin |
| @rc-component/dialog | 1.10.0 | app/admin |
| @rc-component/drawer | 1.4.4 | app/admin |
| @rc-component/dropdown | 2.0.2 | app/admin |
| @rc-component/form | 1.8.6 | app/admin |
| @rc-component/image | 1.10.1 | app/admin |
| @rc-component/input | 1.4.2 | app/admin |
| @rc-component/input-number | 1.8.1 | app/admin |
| @rc-component/listy | 1.5.0 | app/admin |
| @rc-component/mentions | 1.14.1 | app/admin |
| @rc-component/menu | 1.6.3 | app/admin |
| @rc-component/mini-decimal | 1.1.4 | app/admin |
| @rc-component/motion | 1.4.0 | app/admin |
| @rc-component/mutate-observer | 2.0.2 | app/admin |
| @rc-component/notification | 2.1.1 | app/admin |
| @rc-component/overflow | 1.0.2 | app/admin |
| @rc-component/pagination | 1.7.0 | app/admin |
| @rc-component/picker | 1.17.0 | app/admin |
| @rc-component/portal | 2.2.1 | app/admin |
| @rc-component/progress | 1.1.0 | app/admin |
| @rc-component/qrcode | 2.0.0 | app/admin |
| @rc-component/rate | 1.0.2 | app/admin |
| @rc-component/resize-observer | 1.1.2 | app/admin |
| @rc-component/segmented | 1.4.0 | app/admin |
| @rc-component/select | 1.12.1 | app/admin |
| @rc-component/slider | 1.2.2 | app/admin |
| @rc-component/steps | 1.2.5 | app/admin |
| @rc-component/switch | 1.0.4 | app/admin |
| @rc-component/table | 1.12.1 | app/admin |
| @rc-component/tabs | 2.0.0 | app/admin |
| @rc-component/tooltip | 1.5.3 | app/admin |
| @rc-component/tour | 2.4.1 | app/admin |
| @rc-component/tree | 1.5.3 | app/admin |
| @rc-component/tree-select | 1.19.0 | app/admin |
| @rc-component/trigger | 3.10.1 | app/admin |
| @rc-component/upload | 1.1.1 | app/admin |
| @rc-component/util | 1.14.1 | app/admin |
| @rc-component/virtual-list | 1.6.1 | app/admin |
| @standard-schema/spec | 1.1.0 | app/service |
| @tanstack/query-core | 5.108.7 | app/admin |
| @tanstack/react-query | 5.108.7 | app/admin |
| @tokenizer/inflate | 0.6.1 | app/service |
| @tokenizer/token | 0.3.0 | app/service |
| @types/d3 | 7.4.3 | app/web |
| @types/d3-array | 3.2.2 | app/web |
| @types/d3-axis | 3.0.6 | app/web |
| @types/d3-brush | 3.0.6 | app/web |
| @types/d3-chord | 3.0.6 | app/web |
| @types/d3-color | 3.1.3 | app/web |
| @types/d3-contour | 3.0.6 | app/web |
| @types/d3-delaunay | 6.0.4 | app/web |
| @types/d3-dispatch | 3.0.7 | app/web |
| @types/d3-drag | 3.0.7 | app/web |
| @types/d3-dsv | 3.0.7 | app/web |
| @types/d3-ease | 3.0.2 | app/web |
| @types/d3-fetch | 3.0.7 | app/web |
| @types/d3-force | 3.0.10 | app/web |
| @types/d3-format | 3.0.4 | app/web |
| @types/d3-geo | 3.1.1 | app/web |
| @types/d3-hierarchy | 3.1.7 | app/web |
| @types/d3-interpolate | 3.0.4 | app/web |
| @types/d3-path | 3.1.1 | app/web |
| @types/d3-polygon | 3.0.2 | app/web |
| @types/d3-quadtree | 3.0.6 | app/web |
| @types/d3-random | 3.0.4 | app/web |
| @types/d3-scale | 4.0.9 | app/web |
| @types/d3-scale-chromatic | 3.1.0 | app/web |
| @types/d3-selection | 3.0.14 | app/web |
| @types/d3-shape | 3.2.0 | app/web |
| @types/d3-time | 3.0.4 | app/web |
| @types/d3-time-format | 4.0.3 | app/web |
| @types/d3-timer | 3.0.2 | app/web |
| @types/d3-transition | 3.0.9 | app/web |
| @types/d3-zoom | 3.0.9 | app/web |
| @types/debug | 4.1.13 | app/web |
| @types/geojson | 7946.0.16 | app/web |
| @types/hast | 3.0.5 | app/web |
| @types/katex | 0.16.8 | app/web |
| @types/mdast | 4.0.4 | app/web |
| @types/ms | 2.1.0 | app/web |
| @types/node | 26.6.6 | app/service |
| @types/trusted-types | 2.0.7 | app/web |
| @types/unist | 3.0.3 | app/web |
| @upsetjs/venn.js | 2.0.0 | app/web |
| Lobe Icons (model brands) | 2026-11-20 / 2026-12-13 | app/web |
| abstract-logging | 2.0.1 | app/service |
| ajv | 8.20.0 | app/service |
| ajv-formats | 3.0.1 | app/service |
| ansi-regex | 6.6.0 | app/service |
| ansi-styles | 6.2.3 | app/service |
| antd | 6.7.3 | app/admin |
| atomic-sleep | 1.0.0 | app/service |
| avvio | 9.3.1 | app/service |
| bail | 2.0.2 | app/web |
| balanced-match | 4.0.4 | app/service |
| base64-js | 1.5.1 | app/service |
| better-auth | 1.7.25 | app/service |
| better-call | 1.4.5 | app/service |
| bowser | 2.15.0 | app/service |
| brace-expansion | 5.0.13 | app/service |
| brotli | 2.2.0 | app/service |
| buffer | 5.6.0 | app/service |
| ccount | 2.0.1 | app/web |
| character-entities | 2.0.2 | app/web |
| chardet | 2.2.0 | app/service |
| clsx | 2.1.1 | app/admin |
| comma-separated-tokens | 2.0.3 | app/web |
| commander | 15.1.0 | app/web |
| commander | 7.2.0 | app/web |
| compute-scroll-into-view | 3.2.2 | app/admin |
| content-disposition | 3.0.0 | app/service |
| cookie | 2.0.2 | app/service |
| cose-base | 1.0.3 | app/web |
| cose-base | 2.2.0 | app/web |
| csstype | 3.2.4 | app/admin |
| cytoscape | 3.35.0 | app/web |
| cytoscape-cose-bilkent | 4.1.0 | app/web |
| cytoscape-fcose | 2.2.0 | app/web |
| dagre-d3-es | 7.0.14 | app/web |
| dayjs | 1.11.23 | app/admin, app/web |
| debug | 4.4.3 | app/service, app/web |
| decode-named-character-reference | 1.3.0 | app/web |
| defu | 6.1.7 | app/service |
| depd | 2.0.0 | app/service |
| dequal | 2.0.3 | app/service, app/web |
| devlop | 1.1.0 | app/web |
| dfa | 2.0.0 | app/service |
| docx | 9.16.2 | app/service |
| duplexify | 4.1.3 | app/service |
| emoji-regex | 10.6.0 | app/service |
| end-of-stream | 1.4.5 | app/service |
| es-toolkit | 1.53.2 | app/web |
| escalade | 3.2.0 | app/service |
| escape-html | 1.0.3 | app/service |
| escape-string-regexp | 5.0.0 | app/web |
| events | 3.3.0 | app/service |
| eventsource-parser | 3.1.1 | app/service |
| extend | 3.0.2 | app/web |
| fast-decode-uri-component | 1.0.1 | app/service |
| fast-deep-equal | 3.1.3 | app/service |
| fast-json-stringify | 7.3.6 | app/service |
| fast-querystring | 1.1.2 | app/service |
| fastify | 5.12.8 | app/service |
| fastify-plugin | 6.0.1 | app/service |
| fastify-type-provider-zod | 7.0.0 | app/service |
| fflate | 0.8.4 | app/service |
| file-type | 22.3.0 | app/service |
| find-my-way | 9.10.1 | app/service |
| fontkit | 3.1.1 | app/service |
| get-east-asian-width | 1.7.0 | app/service |
| hachure-fill | 0.5.2 | app/web |
| hast-util-from-html | 2.1.0 | app/web |
| hast-util-from-parse5 | 8.0.4 | app/web |
| hast-util-parse-selector | 4.0.0 | app/web |
| hastscript | 9.0.3 | app/web |
| http-errors | 2.0.1 | app/service |
| iconv-lite | 0.6.3 | app/web |
| import-meta-resolve | 4.2.0 | app/web |
| ip-address | 10.7.6 | app/service |
| ipaddr.js | 2.5.0 | app/service |
| is-mobile | 5.0.0 | app/admin |
| is-plain-obj | 4.1.0 | app/web |
| jiti | 2.7.0 | app/service |
| jose | 6.2.17 | app/service |
| json-schema-ref-resolver | 3.0.1 | app/service |
| json-schema-resolver | 3.0.0 | app/service |
| json-schema-traverse | 1.0.0 | app/service |
| json2mq | 0.2.0 | app/admin |
| katex | 0.19.1 | app/web |
| khroma | 2.1.0 | app/web |
| kysely | 0.28.20 | app/service |
| layout-base | 1.0.2 | app/web |
| layout-base | 2.0.1 | app/web |
| linebreak | 2.2.0 | app/service |
| lodash-es | 4.18.1 | app/web |
| longest-streak | 3.1.0 | app/web |
| lowlight | 3.3.0 | app/web |
| markdown-table | 3.1.0 | app/web |
| marked | 16.4.2 | app/web |
| mdast-util-find-and-replace | 3.0.4 | app/web |
| mdast-util-from-markdown | 2.1.0 | app/web |
| mdast-util-gfm | 3.1.0 | app/web |
| mdast-util-gfm-autolink-literal | 2.1.0 | app/web |
| mdast-util-gfm-footnote | 2.1.0 | app/web |
| mdast-util-gfm-strikethrough | 2.0.1 | app/web |
| mdast-util-gfm-table | 2.0.1 | app/web |
| mdast-util-gfm-task-list-item | 2.0.1 | app/web |
| mdast-util-math | 3.0.0 | app/web |
| mdast-util-phrasing | 4.1.0 | app/web |
| mdast-util-to-hast | 13.2.2 | app/web |
| mdast-util-to-markdown | 2.2.3 | app/web |
| mdast-util-to-string | 4.0.0 | app/web |
| mermaid | 12.4.1 | app/web |
| micromark | 4.0.3 | app/web |
| micromark-core-commonmark | 2.0.4 | app/web |
| micromark-extension-gfm | 3.0.0 | app/web |
| micromark-extension-gfm-autolink-literal | 2.1.0 | app/web |
| micromark-extension-gfm-footnote | 2.1.0 | app/web |
| micromark-extension-gfm-strikethrough | 2.1.0 | app/web |
| micromark-extension-gfm-table | 2.1.2 | app/web |
| micromark-extension-gfm-tagfilter | 2.0.0 | app/web |
| micromark-extension-gfm-task-list-item | 2.1.0 | app/web |
| micromark-extension-math | 3.1.0 | app/web |
| micromark-factory-destination | 2.0.1 | app/web |
| micromark-factory-label | 2.0.1 | app/web |
| micromark-factory-space | 2.1.0 | app/web |
| micromark-factory-title | 2.0.1 | app/web |
| micromark-factory-whitespace | 2.0.1 | app/web |
| micromark-util-character | 2.1.1 | app/web |
| micromark-util-chunked | 2.0.1 | app/web |
| micromark-util-classify-character | 2.0.1 | app/web |
| micromark-util-combine-extensions | 2.0.1 | app/web |
| micromark-util-decode-numeric-character-reference | 2.0.2 | app/web |
| micromark-util-decode-string | 2.0.1 | app/web |
| micromark-util-edit-map | 1.0.0 | app/web |
| micromark-util-encode | 2.0.1 | app/web |
| micromark-util-html-tag-name | 2.0.1 | app/web |
| micromark-util-normalize-identifier | 2.0.1 | app/web |
| micromark-util-resolve-all | 2.0.1 | app/web |
| micromark-util-sanitize-uri | 2.0.1 | app/web |
| micromark-util-subtokenize | 2.1.0 | app/web |
| micromark-util-symbol | 2.0.1 | app/web |
| micromark-util-types | 2.0.3 | app/web |
| mime | 3.0.0 | app/service |
| ms | 2.1.3 | app/service, app/web |
| nanoid | 6.0.2 | app/service |
| nanostores | 1.5.5 | app/service |
| node-pg-migrate | 9.0.0 | app/service |
| on-exit-leak-free | 2.1.2 | app/service |
| openapi-types | 12.1.3 | app/service |
| package-manager-detector | 1.10.0 | app/web |
| parse5 | 8.1.1 | app/web |
| path-data-parser | 0.1.0 | app/web |
| pdfkit | 0.21.0 | app/service |
| pg | 8.23.1 | app/service |
| pg-cloudflare | 1.4.1 | app/service |
| pg-connection-string | 2.14.1 | app/service |
| pg-pool | 3.14.0 | app/service |
| pg-protocol | 1.16.1 | app/service |
| pg-types | 2.2.0 | app/service |
| pgpass | 1.0.5 | app/service |
| pino | 10.4.0 | app/service |
| pino-abstract-transport | 3.0.0 | app/service |
| pino-std-serializers | 7.1.0 | app/service |
| png-js | 3.0.0 | app/service |
| points-on-curve | 0.2.0 | app/web |
| points-on-path | 0.2.1 | app/web |
| postgres-array | 2.0.0 | app/service |
| postgres-bytea | 1.0.1 | app/service |
| postgres-date | 1.0.7 | app/service |
| postgres-interval | 1.2.0 | app/service |
| process-warning | 5.1.1 | app/service |
| property-information | 7.2.0 | app/web |
| quick-format-unescaped | 4.0.4 | app/service |
| react | 19.3.1 | app/admin, app/web |
| react-dom | 19.3.1 | app/admin, app/web |
| react-is | 19.3.1 | app/admin |
| readable-stream | 3.6.2 | app/service |
| real-require | 1.0.0 | app/service |
| remark-gfm | 4.0.1 | app/web |
| remark-math | 6.0.0 | app/web |
| remark-parse | 11.0.0 | app/web |
| remark-rehype | 11.1.2 | app/web |
| remark-stringify | 11.0.0 | app/web |
| require-from-string | 2.0.2 | app/service |
| restructure | 3.0.2 | app/service |
| ret | 0.5.1 | app/service |
| reusify | 1.1.0 | app/service |
| rfdc | 1.4.1 | app/service |
| rou3 | 0.9.2 | app/service |
| roughjs | 4.6.6 | app/web |
| safe-buffer | 5.2.1 | app/service |
| safe-regex2 | 5.1.2 | app/service |
| safe-stable-stringify | 2.5.0 | app/service |
| safer-buffer | 2.1.2 | app/web |
| scheduler | 0.28.0 | app/admin, app/web |
| scroll-into-view-if-needed | 3.2.1 | app/admin |
| set-cookie-parser | 3.2.2 | app/service |
| sonic-boom | 4.2.1 | app/service |
| space-separated-tokens | 2.0.2 | app/web |
| statuses | 2.0.2 | app/service |
| stream-browserify | 3.0.0 | app/service |
| stream-shift | 1.0.3 | app/service |
| string-convert | 0.2.1 | app/admin |
| string-width | 7.2.0 | app/service |
| string_decoder | 1.3.0 | app/service |
| strip-ansi | 7.2.0 | app/service |
| strtok3 | 10.8.0 | app/service |
| stylis | 4.4.0 | app/admin, app/web |
| thread-stream | 4.2.1 | app/service |
| throttle-debounce | 5.0.2 | app/admin |
| tinyexec | 1.3.1 | app/web |
| toad-cache | 3.7.4 | app/service |
| toidentifier | 1.0.1 | app/service |
| token-types | 6.2.0 | app/service |
| trim-lines | 3.0.1 | app/web |
| trough | 2.2.0 | app/web |
| ts-dedent | 2.3.0 | app/web |
| uint8array-extras | 1.6.0 | app/service |
| undici | 8.12.4 | app/service |
| undici-types | 8.9.0 | app/service |
| unicode-properties | 2.0.2 | app/service |
| unicode-trie | 3.0.0 | app/service |
| unified | 11.0.5 | app/web |
| unist-util-is | 6.0.1 | app/web |
| unist-util-position | 5.0.0 | app/web |
| unist-util-remove-position | 5.0.0 | app/web |
| unist-util-stringify-position | 4.0.0 | app/web |
| unist-util-visit | 5.2.0 | app/web |
| unist-util-visit-parents | 6.1.0 | app/web |
| util-deprecate | 1.0.2 | app/service |
| vfile | 6.0.3 | app/web |
| vfile-location | 5.0.4 | app/web |
| vfile-message | 4.0.4 | app/web |
| web-namespaces | 2.0.1 | app/web |
| wrap-ansi | 9.0.2 | app/service |
| ws | 8.23.0 | app/service |
| xtend | 4.0.2 | app/service |
| yargs | 18.0.0 | app/service |
| zod | 4.6.7 | app/service |
| zwitch | 2.0.4 | app/web |

## OFL-1.1

| 包或资源 | 版本或来源 | 使用位置 |
| --- | --- | --- |
| KaTeX fonts (TTF, WOFF, WOFF2) | Version 1.1 | app/web |
| Noto Sans CJK SC, Noto Sans CJK JP (Regular, Bold) | Version 2.004 | app/service |

## Unknown

| 包或资源 | 版本或来源 | 使用位置 |
| --- | --- | --- |
| hoshizora-design/ai-image-loader.mjs | 48169c1 | app/web |
| hoshizora-design/ai-model-selector.mjs | ed315d6 | app/web |
| hoshizora-design/ai-typing-indicator.mjs | 48169c1 | app/web |

## Unlicense

| 包或资源 | 版本或来源 | 使用位置 |
| --- | --- | --- |
| robust-predicates | 3.0.3 | app/web |
