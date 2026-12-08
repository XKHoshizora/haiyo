# hoshizora-design (vendored)

Two components the product owner designed, copied verbatim from his repository:

- Source: https://github.com/XKHoshizora/hoshizora-design
- Commit: `48169c1`
- Copied: 2026-12-08

| File | Upstream path | SHA-256 |
| --- | --- | --- |
| `ai-image-loader.mjs` | `ai-image-loading/ai-image-loader.mjs` | `6c5ad7fad332d45324c30693b8cd12ca5c8c31095fbcd515085934a13f62b776` |
| `ai-typing-indicator.mjs` | `ai-typing-indicator/ai-typing-indicator.mjs` | `ae548d6f5389ea66ac1c15d7206341879864a7f513755a9b21cf13a2050263d6` |

**Do not edit these two files.** They are upstream's native ES modules (default and named exports), imported as they are. To
update, copy a newer upstream `.mjs` over them byte for byte (upstream's bytes: LF line ends), and update the commit, the date and
the hashes above. Only these two modules are copied: no classic-script `.js` copies, fonts, demo pages, review notes or test pages.

The app uses them only through its own wrappers, `src/ui/AiImageLoader.jsx` and `src/ui/AiTypingIndicator.jsx`.
