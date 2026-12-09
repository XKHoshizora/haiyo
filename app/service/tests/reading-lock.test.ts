import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CHILD_PACKAGES } from "../src/attachments/reading/launch.ts";

/**
 * The reading libraries in the service's lock, the one the production image installs (design 2026-12-09 §7, T2): what reading adds
 * is one package, pinned, permissive, with no install script and no package of its own. The Office readers are the service's own
 * (attachments/reading): no Office parsing library is installed.
 */

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { dependencies: Record<string, string> };
const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8")) as {
  packages: Record<string, { version?: string; license?: string; resolved?: string; hasInstallScript?: boolean; dependencies?: unknown; optionalDependencies?: unknown; peerDependencies?: unknown }>;
};

describe("the reading libraries in the lock", () => {
  it("chardet 2.2.0: pinned exactly, MIT, from the public registry, no install script, no dependency of its own", () => {
    expect(pkg.dependencies.chardet).toBe("2.2.0");
    const entry = lock.packages["node_modules/chardet"]!;
    expect(entry).toBeDefined();
    expect([entry.version, entry.license, entry.resolved]).toEqual(["2.2.0", "MIT", "https://registry.npmjs.org/chardet/-/chardet-2.2.0.tgz"]);
    expect([entry.hasInstallScript, entry.dependencies, entry.optionalDependencies, entry.peerDependencies]).toEqual([undefined, undefined, undefined, undefined]);
    // Nothing nested under it either.
    expect(Object.keys(lock.packages).filter((k) => k.startsWith("node_modules/chardet/"))).toEqual([]);
  });

  it("every package the child loads is a production dependency (the image installs only those)", () => {
    for (const name of CHILD_PACKAGES) expect([name, name in pkg.dependencies]).toEqual([name, true]);
  });

  it("no Office parsing library is installed", () => {
    for (const name of ["mammoth", "read-excel-file", "officeparser", "@xmldom/xmldom", "jszip", "xlsx", "exceljs", "iconv-lite"]) {
      expect([name, pkg.dependencies[name]]).toEqual([name, undefined]);
    }
  });
});
