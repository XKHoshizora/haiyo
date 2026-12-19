// Files bundled outside npm, plus the separate font licence inside the KaTeX package.
import fs from "node:fs";
import { read } from "./notices-packages.mjs";

// The OpenType name table holds the copyright (0), version (5) and licence (13).
// KaTeX's reserved font names are in the fonts themselves, not the package's MIT licence.
function fontNames(path) {
  const bytes = fs.readFileSync(path);
  for (let i = 0; i < bytes.readUInt16BE(4); i++) {
    const at = 12 + i * 16;
    if (bytes.toString("ascii", at, at + 4) !== "name") continue;
    const table = bytes.readUInt32BE(at + 8);
    const strings = table + bytes.readUInt16BE(table + 4);
    const names = {};
    for (let j = 0; j < bytes.readUInt16BE(table + 2); j++) {
      const record = table + 6 + j * 12;
      // Windows platform, US English, UTF-16BE.
      if (bytes.readUInt16BE(record) !== 3 || bytes.readUInt16BE(record + 4) !== 0x409) continue;
      const id = bytes.readUInt16BE(record + 6);
      const start = strings + bytes.readUInt16BE(record + 10);
      const end = start + bytes.readUInt16BE(record + 8);
      names[id] = new TextDecoder("utf-16be").decode(bytes.subarray(start, end));
    }
    if (names[0] && names[5] && names[13]?.includes("SIL Open Font License, Version 1.1")) return names;
  }
  throw new Error(`Review the font licence in ${path}`);
}

function fonts(app, name, dir) {
  const files = fs.readdirSync(dir).filter((n) => /\.(?:ttf|otf|woff2?)$/i.test(n)).sort();
  const records = files.filter((n) => /\.(?:ttf|otf)$/i.test(n)).map((n) => fontNames(dir + "/" + n));
  const unique = (items) => [...new Set(items)].sort();
  const version = unique(records.map((r) => r[5].split(";")[0])).join(", ");
  const ofl = "app/service/assets/fonts/LICENSE-OFL.txt";
  return {
    name, version, app, license: "OFL-1.1",
    texts: [
      { source: dir, text: [...files, "", ...unique(records.map((r) => r[0])), "", ...unique(records.map((r) => r[13]))].join("\n") },
      { source: ofl, text: read(ofl) },
    ],
  };
}

export function assets() {
  for (const entry of fs.readdirSync("app/web/src/vendor")) {
    if (entry !== "hoshizora-design") throw new Error("Add notices for web vendor " + entry);
  }
  const vendor = "app/web/src/vendor/hoshizora-design";
  const icons = "app/web/src/assets/model-brands";
  const baby = vendor + "/licenses/Baby-UI-Apache-2.0.txt";
  const lobe = icons + "/LICENSE-lobe-icons.txt";
  const sources = read(vendor + "/README.md");
  const components = fs.readdirSync(vendor).filter((f) => f.endsWith(".mjs")).sort().map((file) => {
    const commit = sources.split(/\bcommit:?\s+/i).find((part) => part.split("\n\n")[0].includes(file))?.match(/`([a-f0-9]{7,40})`/)?.[1];
    if (!commit) throw new Error(`No upstream revision for ${file}`);
    return {
      app: "web", name: "hoshizora-design/" + file, version: commit, license: "Unknown",
      texts: [{ source: vendor + "/README.md", text: sources.slice(sources.indexOf("- Source:"), sources.indexOf("\n\n| File")) }],
      notes: ["Product owner source. No separate licence declared for this module."],
    };
  });
  const selector = "ai-model-selector.mjs";
  const header = read(vendor + "/" + selector).split("*/")[0];
  if (!header.includes("Adapted from Baby UI")) throw new Error("Review the model selector attribution");
  const copyright = header.slice(header.indexOf("Adapted from")).replace(/\n \* /g, " ").trim();
  return [
    ...components,
    {
      app: "web", name: "Baby UI Model Selector", version: "bf18521 (licence)",
      license: "Apache-2.0", texts: [{ source: selector, text: copyright }, { source: baby, text: read(baby) }],
    },
    {
      app: "web", name: "Lobe Icons (model brands)", version: "2026-11-20 / 2026-12-13", license: "MIT",
      texts: [
        { source: icons + "/README.md", text: read(icons + "/README.md") },
        { source: icons, text: fs.readdirSync(icons).filter((f) => f.endsWith(".svg")).sort().join("\n") },
        { source: lobe, text: read(lobe) },
      ],
    },
    fonts("service", "Noto Sans CJK SC, Noto Sans CJK JP (Regular, Bold)", "app/service/assets/fonts"),
    fonts("web", "KaTeX fonts (TTF, WOFF, WOFF2)", "app/web/node_modules/katex/dist/fonts"),
  ];
}
