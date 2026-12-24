// Run at the repository root after installing the apps' locked trees. --check never writes either file.
import fs from "node:fs";
import { assets } from "./notices-assets.mjs";
import { packagesFor } from "./notices-packages.mjs";

const apps = ["service", "web", "admin", "connector", "dsh-plugin"];
const groups = new Map();
const counts = {};
function add({ name, version, license, app, texts, notes = [] }) {
  if (!groups.has(license)) groups.set(license, new Map());
  const group = groups.get(license);
  const id = `${name}\0${version}`;
  if (!group.has(id)) group.set(id, { name, version, apps: new Set(), texts: new Map(), notes: new Set() });
  const row = group.get(id);
  row.apps.add("app/" + app);
  for (const { source, text } of texts) row.texts.set(source + "\n" + text, `--- ${source} ---\n${text}`);
  for (const note of notes) row.notes.add(note);
}

for (const app of apps) {
  const packages = packagesFor(app);
  counts[app] = packages.length;
  for (const pkg of packages) add(pkg);
}
for (const asset of assets()) add(asset);

const notices = [
  "# 开源组件与许可",
  "",
  "Haiyo 自有代码采用 MIT（见 [LICENSE](LICENSE)）。第三方组件的版权声明、许可正文和来源见 [THIRD-PARTY-LICENSES.txt](THIRD-PARTY-LICENSES.txt)。",
  "",
  "按许可分组，同一包的相同版本只列一次。生产依赖包括间接依赖和各平台的可选包，浏览器打包时可能只用到其中一部分。仅用于开发、测试和构建的工具不计入。",
  "",
  "| 应用 | 生产依赖（按锁文件安装位置计） |",
  "| --- | ---: |",
  ...apps.map((app) => `| app/${app} | ${counts[app]} |`),
  "",
  "服务端用 docx 和 pdfkit 生成 Word、PDF 文件。PDF 嵌入 Noto Sans CJK 的部分字形。网页版使用 KaTeX 字体、Lucide 图标（含源自 Feather 的图标）、Lobe Icons 品牌标识和 hoshizora-design 组件。模型选择器改编自 Baby UI。各品牌商标归各自所有人所有。",
  "",
  "DSH 插件使用宿主提供的 React。iOS 原生壳（app/ios）只用苹果的系统框架，没有第三方包。平台包或组件未提供完整许可时，文本文件会注明来源和缺项。",
  "",
  "依赖或资源更新后，在仓库根目录运行 `node scripts/generate-notices.mjs` 重新生成。",
];
const licenses = ["Haiyo — Third-party licenses", "Original upstream notices and sources follow. Substitutions and unavailable texts are identified."];
const rule = "=".repeat(78);
for (const license of [...groups.keys()].sort()) {
  const group = groups.get(license);
  notices.push("", `## ${license}`, "", "| 包或资源 | 版本或来源 | 使用位置 |", "| --- | --- | --- |");
  licenses.push("", rule, `License: ${license}`, rule);
  // Print identical texts together without merging distinct copyright notices under the same SPDX identifier.
  const byText = new Map();
  for (const id of [...group.keys()].sort()) {
    const { name, version, apps, texts, notes } = group.get(id);
    const where = [...apps].sort().join(", ");
    notices.push(`| ${name} | ${version} | ${where} |`);
    const body = [...notes, ...texts.values()].join("\n\n");
    if (!byText.has(body)) byText.set(body, []);
    byText.get(body).push(`${name} ${version} (${where})`);
  }
  for (const [body, headings] of byText) licenses.push("", "-".repeat(78), ...headings, "", body);
}

for (const [file, lines] of [["THIRD-PARTY-NOTICES.md", notices], ["THIRD-PARTY-LICENSES.txt", licenses]]) {
  const content = lines.join("\n").replace(/[ \t]+$/gm, "").trimEnd() + "\n";
  if (process.argv.includes("--check")) {
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== content) {
      console.error(`${file} is stale. Run node scripts/generate-notices.mjs from the repository root.`);
      process.exitCode = 1;
    }
  } else fs.writeFileSync(file, content);
}
console.log(JSON.stringify({ ...counts, entries: [...groups.values()].reduce((n, group) => n + group.size, 0) }));
