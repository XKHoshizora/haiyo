# 第三方声明（运营后台 app/admin）

运营后台在浏览器里用到的第三方代码，全部来自下面这棵锁定的依赖树（`package-lock.json`）。它们都使用 MIT 许可：可以商用，只要求保留版权声明和许可文本。开发和打包工具（vite、vitest、eslint 等）不进入产品，不列在这里。

生产依赖 75 个（按安装位置计），其中直接依赖 4 个。依赖变化后在 app/admin 运行 `node scripts/notices.mjs` 重新生成。

**尚未完成：** 生成时没有安装 node_modules（或有 75 个包没有找到许可文件），所以版权行和许可全文还没有复制进来。安装（`npm ci`）后运行 `node scripts/notices.mjs` 即可补全；在此之前，下面的 MIT 许可通用文本适用于表中每个包，版权人以各包自己的 LICENSE 文件为准。

| 包（安装位置） | 版本 | 许可 | 直接依赖 | 版权行 |
| --- | --- | --- | --- | --- |
| `@ant-design/colors` | 8.0.1 | MIT |  |  |
| `@ant-design/cssinjs` | 2.1.2 | MIT |  |  |
| `@ant-design/cssinjs-utils` | 2.1.3 | MIT |  |  |
| `@ant-design/fast-color` | 3.0.1 | MIT |  |  |
| `@ant-design/icons` | 6.3.4 | MIT |  |  |
| `@ant-design/icons-svg` | 4.6.0 | MIT |  |  |
| `@ant-design/react-slick` | 2.0.0 | MIT |  |  |
| `@babel/runtime` | 7.29.17 | MIT |  |  |
| `@emotion/hash` | 0.8.0 | MIT |  |  |
| `@emotion/unitless` | 0.7.5 | MIT |  |  |
| `@rc-component/async-validator` | 6.0.1 | MIT |  |  |
| `@rc-component/async-validator › @babel/runtime` | 8.1.5 | MIT |  |  |
| `@rc-component/cascader` | 1.26.0 | MIT |  |  |
| `@rc-component/checkbox` | 2.0.0 | MIT |  |  |
| `@rc-component/collapse` | 1.3.0 | MIT |  |  |
| `@rc-component/collapse › @babel/runtime` | 8.1.5 | MIT |  |  |
| `@rc-component/color-picker` | 3.1.1 | MIT |  |  |
| `@rc-component/context` | 2.0.2 | MIT |  |  |
| `@rc-component/dialog` | 1.10.0 | MIT |  |  |
| `@rc-component/drawer` | 1.4.4 | MIT |  |  |
| `@rc-component/dropdown` | 2.0.2 | MIT |  |  |
| `@rc-component/form` | 1.8.6 | MIT |  |  |
| `@rc-component/image` | 1.10.1 | MIT |  |  |
| `@rc-component/input` | 1.4.2 | MIT |  |  |
| `@rc-component/input-number` | 1.8.1 | MIT |  |  |
| `@rc-component/listy` | 1.5.0 | MIT |  |  |
| `@rc-component/mentions` | 1.14.1 | MIT |  |  |
| `@rc-component/menu` | 1.6.3 | MIT |  |  |
| `@rc-component/mini-decimal` | 1.1.4 | MIT |  |  |
| `@rc-component/motion` | 1.4.0 | MIT |  |  |
| `@rc-component/mutate-observer` | 2.0.2 | MIT |  |  |
| `@rc-component/notification` | 2.1.1 | MIT |  |  |
| `@rc-component/overflow` | 1.0.2 | MIT |  |  |
| `@rc-component/overflow › @babel/runtime` | 8.1.5 | MIT |  |  |
| `@rc-component/pagination` | 1.7.0 | MIT |  |  |
| `@rc-component/picker` | 1.17.0 | MIT |  |  |
| `@rc-component/portal` | 2.2.1 | MIT |  |  |
| `@rc-component/progress` | 1.1.0 | MIT |  |  |
| `@rc-component/qrcode` | 2.0.0 | MIT |  |  |
| `@rc-component/rate` | 1.0.2 | MIT |  |  |
| `@rc-component/resize-observer` | 1.1.2 | MIT |  |  |
| `@rc-component/segmented` | 1.4.0 | MIT |  |  |
| `@rc-component/segmented › @babel/runtime` | 8.1.5 | MIT |  |  |
| `@rc-component/select` | 1.12.1 | MIT |  |  |
| `@rc-component/slider` | 1.2.2 | MIT |  |  |
| `@rc-component/steps` | 1.2.5 | MIT |  |  |
| `@rc-component/switch` | 1.0.4 | MIT |  |  |
| `@rc-component/table` | 1.12.1 | MIT |  |  |
| `@rc-component/tabs` | 2.0.0 | MIT |  |  |
| `@rc-component/tooltip` | 1.5.3 | MIT |  |  |
| `@rc-component/tour` | 2.4.1 | MIT |  |  |
| `@rc-component/tree` | 1.5.3 | MIT |  |  |
| `@rc-component/tree-select` | 1.19.0 | MIT |  |  |
| `@rc-component/trigger` | 3.10.1 | MIT |  |  |
| `@rc-component/upload` | 1.1.1 | MIT |  |  |
| `@rc-component/util` | 1.14.1 | MIT |  |  |
| `@rc-component/virtual-list` | 1.6.1 | MIT |  |  |
| `@rc-component/virtual-list › @babel/runtime` | 8.1.5 | MIT |  |  |
| `@tanstack/query-core` | 5.108.7 | MIT |  |  |
| `@tanstack/react-query` | 5.108.7 | MIT | 是 |  |
| `antd` | 6.7.3 | MIT | 是 |  |
| `clsx` | 2.1.1 | MIT |  |  |
| `compute-scroll-into-view` | 3.2.2 | MIT |  |  |
| `csstype` | 3.2.4 | MIT |  |  |
| `dayjs` | 1.11.23 | MIT |  |  |
| `is-mobile` | 5.0.0 | MIT |  |  |
| `json2mq` | 0.2.0 | MIT |  |  |
| `react` | 19.3.1 | MIT | 是 |  |
| `react-dom` | 19.3.1 | MIT | 是 |  |
| `react-is` | 19.3.1 | MIT |  |  |
| `scheduler` | 0.28.0 | MIT |  |  |
| `scroll-into-view-if-needed` | 3.2.1 | MIT |  |  |
| `string-convert` | 0.2.1 | MIT |  |  |
| `stylis` | 4.4.0 | MIT |  |  |
| `throttle-debounce` | 5.0.2 | MIT |  |  |

## 许可文本

### MIT License（通用文本）

```
Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```
