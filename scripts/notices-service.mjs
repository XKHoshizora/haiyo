// What the service (app/service) adds to the notices for the Word and PDF files an Agent makes (docs/design/2026-12-16-office-files.md
// §6): `docx` and `pdfkit` with every package they bring (from app/service/package-lock.json), and the Noto Sans CJK fonts PDFs embed.
// Read by scripts/generate-notices.mjs, which writes both into THIRD-PARTY-NOTICES.md and public/THIRD-PARTY-LICENSES.txt.
import fs from "node:fs";
import path from "node:path";

const SERVICE = "app/service";
/** The packages the service took for Office files; everything they depend on comes with them. */
const ROOTS = ["docx", "pdfkit"];
const FONTS = `${SERVICE}/assets/fonts`;

/**
 * `docx`, `pdfkit` and the packages they bring, from the service's lock, each as npm installs it — a dependency is found as Node finds
 * it, in the nested `node_modules` of the package that needs it before the ones above (docx's own nanoid 6 is not the top-level one):
 * `{name, version, license, at}` (`at`: its folder under app/service), by name and version.
 */
export function servicePackages(root = ".") {
  const lock = JSON.parse(fs.readFileSync(path.join(root, SERVICE, "package-lock.json"), "utf8"));
  const seen = new Map();
  const resolve = (from, name) => {
    for (let at = from; ; at = at.includes("/node_modules/") ? at.slice(0, at.lastIndexOf("/node_modules/")) : "") {
      const key = `${at === "" ? "" : `${at}/`}node_modules/${name}`;
      if (lock.packages[key]) return key;
      if (at === "") return null;
    }
  };
  const walk = (key) => {
    const entry = lock.packages[key];
    const name = key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
    if (!entry || seen.has(key)) return;
    seen.set(key, { name, version: entry.version, license: entry.license || "See upstream", at: key });
    for (const dependency of Object.keys(entry.dependencies ?? {})) {
      const found = resolve(key, dependency);
      if (found !== null) walk(found);
    }
  };
  for (const name of ROOTS) walk(`node_modules/${name}`);
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/** The MIT licence's text, for a package that ships none of its own (its author from its package.json). */
const MIT = (holder) =>
  `MIT License\n\nCopyright (c) ${holder}\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.\n`;

/** The section of THIRD-PARTY-NOTICES.md. */
export function serviceSection(root = ".") {
  const rows = servicePackages(root).map((p) => `| ${p.name} | ${p.version} | ${p.license} |`);
  return [
    "",
    "## 服务端：Agent 生成 Word 和 PDF",
    "",
    "app/service 生成 Word 和 PDF 文件用到的包（docx、pdfkit 和它们带来的包，版本来自 app/service/package-lock.json）：",
    "",
    "| 包 | 版本 | 许可 |",
    "| --- | --- | --- |",
    ...rows,
    "",
    "PDF 嵌入的字体：Noto Sans CJK SC 和 Noto Sans CJK JP（Regular、Bold），SIL Open Font License 1.1，许可全文见 app/service/assets/fonts/LICENSE-OFL.txt。生成 PDF 时只嵌入用到的字形。",
    "",
  ].join("\n");
}

/** The licence texts for public/THIRD-PARTY-LICENSES.txt: each package's own file (or where it is published), then the fonts'. */
export function serviceLicenses(root = ".") {
  const out = ["", "=".repeat(78), "app/service: packages for Word and PDF files, and the fonts PDFs embed", ""];
  for (const p of servicePackages(root)) {
    const folder = path.join(root, SERVICE, p.at);
    out.push("=".repeat(78), `${p.name} ${p.version}`, `License: ${p.license}`);
    const files = fs.existsSync(folder) ? fs.readdirSync(folder).filter((f) => /^(licen[cs]e|copying|notice)(?:[.-]|$)/i.test(f)) : [];
    if (files.length === 0) {
      // No licence file of its own: the licence it names, its holder from its package.json (MIT is the only one met here).
      const pkg = fs.existsSync(path.join(folder, "package.json")) ? JSON.parse(fs.readFileSync(path.join(folder, "package.json"), "utf8")) : {};
      const author = typeof pkg.author === "string" ? pkg.author : (pkg.author?.name ?? `the ${p.name} authors`);
      if (p.license === "MIT") out.push("--- (no licence file; the MIT licence it names) ---", MIT(author));
      out.push(`Upstream: https://www.npmjs.com/package/${p.name}/v/${p.version}`);
    }
    for (const f of files) out.push(`--- ${f} ---`, fs.readFileSync(path.join(folder, f), "utf8"));
    out.push("");
  }
  out.push("=".repeat(78), "Noto Sans CJK SC, Noto Sans CJK JP (NotoSansSC-*.otf, NotoSansJP-*.otf)", "License: OFL-1.1", "--- LICENSE-OFL.txt ---", fs.readFileSync(path.join(root, FONTS, "LICENSE-OFL.txt"), "utf8"));
  return out.join("\n");
}
