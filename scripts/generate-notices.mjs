// Writes THIRD-PARTY-NOTICES.md and THIRD-PARTY-LICENSES.txt at the repository root: what the service (app/service) takes for the Word
// and PDF files an Agent makes, and the fonts those PDFs embed (scripts/notices-service.mjs; docs/design/2026-12-16-office-files.md §6).
// Run from the repository root after app/service's `npm ci`: `node scripts/generate-notices.mjs`. The back office keeps its own list
// (app/admin/scripts/notices.mjs → app/admin/THIRD-PARTY-NOTICES.md).
//
// (Until 2026-12-19 this also listed the dependencies of the first version at the repository root, removed with it: tag `legacy-root-app`.)
import fs from "node:fs";
import { serviceLicenses, servicePackages, serviceSection } from "./notices-service.mjs";

const clean = (text) => text.split("\n").map((line) => line.trimEnd()).join("\n").trimEnd() + "\n";
fs.writeFileSync(
  "THIRD-PARTY-LICENSES.txt",
  clean(["Haiyo — Third-party licenses", "Original upstream copyright notices follow.", serviceLicenses()].join("\n")),
);
fs.writeFileSync(
  "THIRD-PARTY-NOTICES.md",
  clean(
    [
      "# 开源组件与许可",
      "",
      "Haiyo 自有代码采用 MIT（见 [LICENSE](LICENSE)）。下面列出随产品分发、许可要求署名的第三方组件；许可全文在 [THIRD-PARTY-LICENSES.txt](THIRD-PARTY-LICENSES.txt)。依赖升级后运行 `node scripts/generate-notices.mjs` 重新生成。",
      "",
      "运营后台用到的组件另见 [app/admin/THIRD-PARTY-NOTICES.md](app/admin/THIRD-PARTY-NOTICES.md)。",
      serviceSection(),
    ].join("\n"),
  ),
);
console.log(JSON.stringify({ servicePackages: servicePackages().length }));
