// What the service (app/service) adds to the notices for the Word and PDF files an Agent makes (docs/design/2026-12-16-office-files.md
// §6): `docx` and `pdfkit` with every package they bring (from app/service/package-lock.json), and the Noto Sans CJK fonts PDFs embed.
// Read by scripts/generate-notices.mjs, which writes both into THIRD-PARTY-NOTICES.md and public/THIRD-PARTY-LICENSES.txt.
import fs from "node:fs";
import path from "node:path";

const SERVICE = "app/service";
/** The packages the service took for Office files; everything they depend on comes with them. */
const ROOTS = ["docx", "pdfkit"];
const FONTS = `${SERVICE}/assets/fonts`;

/** `docx`, `pdfkit` and the packages they bring, from the service's lock: `{name, version, license}`, by name. */
export function servicePackages(root = ".") {
  const lock = JSON.parse(fs.readFileSync(path.join(root, SERVICE, "package-lock.json"), "utf8"));
  const seen = new Map();
  const walk = (name) => {
    const entry = lock.packages[`node_modules/${name}`];
    if (!entry || seen.has(name)) return;
    seen.set(name, { name, version: entry.version, license: entry.license || "See upstream" });
    for (const dependency of Object.keys(entry.dependencies ?? {})) walk(dependency);
  };
  for (const name of ROOTS) walk(name);
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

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
    const folder = path.join(root, SERVICE, "node_modules", p.name);
    out.push("=".repeat(78), `${p.name} ${p.version}`, `License: ${p.license}`);
    const files = fs.existsSync(folder) ? fs.readdirSync(folder).filter((f) => /^(licen[cs]e|copying|notice)(?:[.-]|$)/i.test(f)) : [];
    if (files.length === 0) out.push(`Upstream: https://www.npmjs.com/package/${p.name}`);
    for (const f of files) out.push(`--- ${f} ---`, fs.readFileSync(path.join(folder, f), "utf8"));
    out.push("");
  }
  out.push("=".repeat(78), "Noto Sans CJK SC, Noto Sans CJK JP (NotoSansSC-*.otf, NotoSansJP-*.otf)", "License: OFL-1.1", "--- LICENSE-OFL.txt ---", fs.readFileSync(path.join(root, FONTS, "LICENSE-OFL.txt"), "utf8"));
  return out.join("\n");
}
