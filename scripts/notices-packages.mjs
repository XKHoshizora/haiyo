// npm's lock paths use "/" on every host. Resolve each edge from its own installation, including nested copies.
import fs from "node:fs";

export const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n?/g, "\n").trimEnd();
const json = (file) => JSON.parse(read(file));

function resolve(packages, at, name) {
  for (;;) {
    const key = `${at ? at + "/" : ""}node_modules/${name}`;
    if (packages[key]) return key;
    if (!at) return null;
    at = at.slice(0, Math.max(0, at.lastIndexOf("/node_modules/")));
  }
}

export function productionTree(app, manifest, packages) {
  const seen = new Set();
  function visit(at, pkg) {
    // Web declares its two build tools under dependencies. Only vite.config.mjs loads them.
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies }).sort()) {
      if (!at && app === "web" && ["vite", "@vitejs/plugin-react"].includes(name)) continue;
      // pdf.js names a canvas for Node as optional; the page draws on the browser's own, and nothing of that package is shipped
      // (its builds for other machines are not even installed).
      if (app === "web" && name === "@napi-rs/canvas") continue;
      const key = resolve(packages, at, name);
      const optionalPeer = pkg.peerDependenciesMeta?.[name]?.optional;
      if (!key) {
        if (optionalPeer) continue;
        throw new Error(`app/${app}: no locked ${name} for ${at || "package.json"}`);
      }
      // An optional peer can be present solely for a developer tool (e.g. the service's Vitest).
      if (optionalPeer && (packages[key].dev || packages[key].devOptional)) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      visit(key, packages[key]);
    }
  }
  visit("", manifest);
  return [...seen].sort();
}

// Keep embedded notices too (e.g. Undici's milo and fetch, and the copy of zod3-to-json-schema in provider-utils).
function licenseFiles(dir, prefix = "") {
  const files = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && e.name !== "node_modules") files.push(...licenseFiles(dir + "/" + e.name, prefix + e.name + "/"));
    if (e.isFile() && /^(?:third[-_ ]party[-_ ])?(?:licen[cs]es?|copying|notices?|copyright(?:notice)?|ofl)(?:[-_][\w-]+)?(?:\.(?:md|txt|rst|html))?$/i.test(e.name)) {
      files.push(prefix + e.name);
    }
  }
  return files.sort();
}

function readmeLicense(dir) {
  const file = fs.readdirSync(dir).sort().find((n) => /^readme(?:\.md|\.txt|\.markdown)?$/i.test(n));
  if (!file) return;
  const text = /^#+[ \t]*licen[cs]e[ \t]*\n([\s\S]*?)(?=^#+\s|(?![\s\S]))/im.exec(read(dir + "/" + file))?.[1].trim();
  if (text && /permission is hereby granted/i.test(text) && /the software is provided/i.test(text)) {
    return { source: file + " (license section)", text: text.replaceAll("&lt;", "<").replaceAll("&gt;", ">") };
  }
}

// These packages refer to a repository licence, or publish only its identifier. Keep the source explicit.
const shared = {
  "@ai-sdk/provider-utils": "ai",
  "@aws-sdk/credential-provider-http": "@aws-sdk/client-s3",
  "@aws-sdk/credential-provider-login": "@aws-sdk/client-s3",
  "@aws-sdk/nested-clients": "@aws-sdk/client-s3",
  "@ant-design/icons-svg": "@ant-design/icons",
};

function mitTerms() {
  const terms = read("LICENSE").match(/Permission is hereby granted[\s\S]+/);
  if (!terms) throw new Error("The root MIT licence has changed. Review the fallback terms.");
  return terms[0];
}

function packageNotice(app, key, entry) {
  const name = entry.name ?? key.split("node_modules/").at(-1);
  const dir = `app/${app}/${key}`;
  const { version } = entry;
  const notes = [];
  const texts = [];
  let license = entry.license;
  // The same lock contains OS-specific binaries, even on hosts that cannot install them. Use the checked-in
  // upstream notices for these builds on every OS so that Linux CI checks the same document as Windows.
  const native = name.startsWith("@img/sharp-") || key.startsWith("node_modules/@img/sharp-wasm32/node_modules/");
  if (native) {
    const saved = `scripts/notices/${name.split("/").at(-1)}-${version}.txt`;
    if (name.startsWith("@img/") && fs.existsSync(saved)) {
      if (fs.existsSync(dir)) {
        const upstream = ["README.md", "versions.json", "LICENSE"].map((file) => "--- " + file + " ---\n" + read(dir + "/" + file));
        if ([name + " " + version, "", ...upstream].join("\n") !== read(saved)) throw new Error("Refresh " + saved + " from " + dir);
      }
      texts.push({ source: saved, text: read(saved) });
      notes.push("Platform notice preserved locally. The package omits the full LGPL text.");
    } else {
      notes.push("Optional target from the lock. No target-specific licence file in the offline inventory.");
      if (license === "MIT") texts.push({ source: "MIT terms (upstream copyright unavailable)", text: mitTerms() });
      if (license?.includes("Apache-2.0")) {
        texts.push({ source: "sharp/LICENSE (Apache terms only)", text: read("app/service/node_modules/sharp/LICENSE") });
      }
    }
  } else {
    const pkg = json(dir + "/package.json");
    if (pkg.version !== version || pkg.name !== name) throw new Error(`${dir} does not match ${name}@${version}`);
    const files = licenseFiles(dir);
    for (const file of files) texts.push({ source: file, text: read(dir + "/" + file) });
    license ||= pkg.license;
    if (!entry.license) notes.push("Missing licence identifier in the lock.");
    if (!license && texts.some(({ text }) => /^The MIT License \(MIT\)/i.test(text))) {
      license = "MIT";
      notes.push("MIT identified from the package licence text.");
    }
    if (!files.some((f) => !f.includes("/") && /^(licen[cs]e|copying)/i.test(f)) || name === "@workflow/serde") {
      const section = readmeLicense(dir);
      if (section) {
        texts.push(section);
        notes.push("No separate licence file. Full terms in the README.");
      } else if (shared[name]) {
        const sibling = `app/${app}/node_modules/${shared[name]}`;
        if (json(sibling + "/package.json").license !== license) throw new Error(`Review ${name}'s shared licence`);
        texts.push({ source: shared[name] + "/LICENSE (same repository)", text: read(sibling + "/LICENSE") });
        notes.push(`No package-level licence file. Shared repository terms from ${shared[name]}.`);
      } else if (license === "MIT") {
        // Do not pass an inferred author off as an upstream copyright notice.
        const author = typeof pkg.author === "string" ? pkg.author.split("<")[0].trim() : pkg.author?.name;
        const credit = name === "remark-math" ? read(dir + "/readme.md").match(/^\[MIT\].*©.*$/m)?.[0] : null;
        texts.push({ source: "MIT terms (no upstream licence file)", text: `${credit ?? "Package author: " + (author ?? "not specified")}\n\n${mitTerms()}` });
        notes.push("No full upstream text. Verify copyright notice. MIT terms and available credit shown.");
      } else if (name === "@workflow/serde" && license === "Apache-2.0") {
        notes.push("LICENSE.md only points to the repository. Standard Apache terms included.");
      } else notes.push("No package licence file found.");
    }
  }
  if (license === "Apache-2.0" && !texts.some(({ text }) => /TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION/i.test(text))) {
    texts.push({ source: "Apache-2.0 (standard terms)", text: read("app/service/node_modules/sharp/LICENSE") });
  }
  return { name, version, license: license || "Unknown", app, texts, notes };
}

export function packagesFor(app) {
  const root = "app/" + app;
  const manifest = json(root + "/package.json");
  const { packages } = json(root + "/package-lock.json");
  return productionTree(app, manifest, packages).map((key) => packageNotice(app, key, packages[key]));
}
