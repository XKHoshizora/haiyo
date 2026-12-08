// Writes app/admin/THIRD-PARTY-NOTICES.md from the locked tree (docs/research/2026-12-08-admin-dependencies-antd6.md §4.4: every
// production package — what the browser bundle can draw from — with its name, version, license, copyright line and license text).
// Run from app/admin: `node scripts/notices.mjs`. With node_modules installed (`npm ci`) each package's own LICENSE file is copied in;
// without it, the list comes from package-lock.json alone and the texts are marked as not yet copied.
import fs from "node:fs";
import path from "node:path";

const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const installed = fs.existsSync("node_modules");

const rows = [];
const texts = [];
const missing = [];

/** A package's own license file, or null. */
function licenseFile(folder) {
  const file = fs.readdirSync(folder).find((f) => /^(licen[cs]e|copying)(?:[.-]|$)/i.test(f) && fs.statSync(path.join(folder, f)).isFile());
  return file ? fs.readFileSync(path.join(folder, file), "utf8").trim() : null;
}
/** The license text a package states in its README's "License" section (some ship no license file), or null. */
function readmeLicense(folder) {
  const file = fs.readdirSync(folder).find((f) => /^readme(?:\.|$)/i.test(f));
  if (!file) return null;
  const m = /^#+\s*licen[cs]e\s*$([\s\S]*?)(?=^#+\s|(?![\s\S]))/im.exec(fs.readFileSync(path.join(folder, file), "utf8"));
  const text = m?.[1].trim().replace(/&lt;/g, "<").replace(/&gt;/g, ">") ?? "";
  return /permission is hereby granted/i.test(text) ? text : null;
}
/** `github.com/owner/repo` of a package's repository field, or null. */
function repositoryOf(folder) {
  const repo = JSON.parse(fs.readFileSync(path.join(folder, "package.json"), "utf8")).repository;
  const url = typeof repo === "string" ? repo : repo?.url ?? "";
  const m = /github\.com[/:]([^/]+)\/([^/#.]+)/i.exec(url);
  return m ? `github.com/${m[1].toLowerCase()}/${m[2].toLowerCase()}` : null;
}
// A package that ships no text of its own may be one of several published from ONE repository (one LICENSE for all): its sibling's file.
const byRepository = new Map();
if (installed) {
  for (const folder of Object.keys(lock.packages)) {
    if (!folder.startsWith("node_modules/") || !fs.existsSync(folder)) continue;
    const repo = repositoryOf(folder);
    const text = repo && licenseFile(folder);
    if (text && !byRepository.has(repo)) byRepository.set(repo, { text, from: folder.replace(/^node_modules\//, "") });
  }
}

for (const [folder, entry] of Object.entries(lock.packages).sort(([a], [b]) => a.localeCompare(b))) {
  if (folder === "" || entry.dev || !folder.startsWith("node_modules/")) continue;
  const name = folder.slice(folder.lastIndexOf("node_modules/") + "node_modules/".length);
  const where = folder.replace(/^node_modules\//, "").replace(/\/node_modules\//g, " › ");
  let copyright = "";
  let text = "";
  let note = "";
  if (installed && fs.existsSync(folder)) {
    text = licenseFile(folder) ?? "";
    if (text === "") {
      text = readmeLicense(folder) ?? "";
      if (text !== "") note = "（这个包没有单独的许可文件，取自它 README 的 License 一节）";
    }
    const sibling = text === "" ? byRepository.get(repositoryOf(folder)) : undefined;
    if (sibling) {
      text = sibling.text;
      note = `（这个包没有单独的许可文件；它和 \`${sibling.from}\` 出自同一个仓库，取那个包的 LICENSE）`;
    }
    copyright = text.split(/\r?\n/).find((l) => /copyright/i.test(l))?.trim() ?? "";
  }
  if (text === "") missing.push(where);
  rows.push({ where, name, version: entry.version, license: entry.license ?? "?", direct: Object.hasOwn(pkg.dependencies, name) && !where.includes("›"), copyright });
  if (text !== "") texts.push(`### ${where} ${entry.version}\n\n${note === "" ? "" : `${note}\n\n`}\`\`\`\n${text}\n\`\`\``);
}

const out = [
  "# 第三方声明（运营后台 app/admin）",
  "",
  "运营后台在浏览器里用到的第三方代码，全部来自下面这棵锁定的依赖树（`package-lock.json`）。它们都使用 MIT 许可：可以商用，只要求保留版权声明和许可文本。开发和打包工具（vite、vitest、eslint 等）不进入产品，不列在这里。",
  "",
  `生产依赖 ${rows.length} 个（按安装位置计），其中直接依赖 ${rows.filter((r) => r.direct).length} 个。依赖变化后在 app/admin 运行 \`node scripts/notices.mjs\` 重新生成。`,
  "",
  installed && missing.length === 0
    ? "下面每个包的许可文本都从安装后的 node_modules 原样复制。"
    : `**尚未完成：** 生成时没有安装 node_modules（或有 ${missing.length} 个包没有找到许可文件），所以版权行和许可全文还没有复制进来。安装（\`npm ci\`）后运行 \`node scripts/notices.mjs\` 即可补全；在此之前，下面的 MIT 许可通用文本适用于表中每个包，版权人以各包自己的 LICENSE 文件为准。`,
  "",
  "| 包（安装位置） | 版本 | 许可 | 直接依赖 | 版权行 |",
  "| --- | --- | --- | --- | --- |",
  ...rows.map((r) => `| \`${r.where}\` | ${r.version} | ${r.license} | ${r.direct ? "是" : ""} | ${r.copyright.replace(/\|/g, "\\|")} |`),
  "",
  "## 许可文本",
  "",
  ...(texts.length > 0
    ? texts
    : [
        "### MIT License（通用文本）",
        "",
        "```",
        "Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the \"Software\"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:",
        "",
        "The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.",
        "",
        "THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.",
        "```",
      ]),
  "",
];
fs.writeFileSync("THIRD-PARTY-NOTICES.md", out.join("\n"));
console.log(JSON.stringify({ production: rows.length, direct: rows.filter((r) => r.direct).length, licenses: [...new Set(rows.map((r) => r.license))], textsMissing: missing.length, installed }));
