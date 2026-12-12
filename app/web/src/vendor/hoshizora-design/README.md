# hoshizora-design (vendored)

Three components the product owner designed, copied verbatim from his repository:

- Source: https://github.com/XKHoshizora/hoshizora-design
- Commit: `48169c1`, copied 2026-12-08 (`ai-image-loader.mjs`, `ai-typing-indicator.mjs`); commit `bf18521`, copied 2026-12-12
  (the model selector's licence); commit `ed315d6`, copied 2026-12-13 (`ai-model-selector.mjs`)

| File | Upstream path | SHA-256 |
| --- | --- | --- |
| `ai-image-loader.mjs` | `ai-image-loading/ai-image-loader.mjs` | `6c5ad7fad332d45324c30693b8cd12ca5c8c31095fbcd515085934a13f62b776` |
| `ai-typing-indicator.mjs` | `ai-typing-indicator/ai-typing-indicator.mjs` | `ae548d6f5389ea66ac1c15d7206341879864a7f513755a9b21cf13a2050263d6` |
| `ai-model-selector.mjs` | `ai-model-selector/ai-model-selector.mjs` | `3100e973dfdbfdd4f14afbd2637f3d4c7eca3acac8e35ac57c61621991f4b69e` |
| `licenses/Baby-UI-Apache-2.0.txt` | `ai-model-selector/licenses/Baby-UI-Apache-2.0.txt` | `c7616b1175cfdfae19f56b33923b0659cb4f16657c3373ef209fa3c0bc6fcdd1` |

**Do not edit these files.** The three `.mjs` are upstream's native ES modules (default and named exports), imported as they are. To
update, copy a newer upstream file over them byte for byte (upstream's bytes: LF line ends), and update the commit, the date and
the hashes above. Only these modules are copied: no classic-script `.js` copies, fonts, demo pages, review notes or test pages.

The model selector is adapted from Baby UI's Model Selector (Copyright 2026 Baby UI contributors) under the Apache License 2.0; its
header names `licenses/Baby-UI-Apache-2.0.txt`, which ships beside it, unchanged, and must stay with it. Its Inter font is not copied:
the app gives it the page's own font (`--ams-font`, styles.css).

The app uses them only through its own wrappers, `src/ui/AiImageLoader.jsx`, `src/ui/AiTypingIndicator.jsx` and `src/ui/AiModelSelector.jsx`.
