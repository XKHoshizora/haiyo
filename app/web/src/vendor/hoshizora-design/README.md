# hoshizora-design (vendored)

Two components the product owner designed, copied verbatim from his repository:

- Source: https://github.com/XKHoshizora/hoshizora-design
- Commit: `6a8e495`
- Copied: 2026-12-08

| File | Upstream path | SHA-256 |
| --- | --- | --- |
| `ai-image-loader.js` | `ai-image-loading/ai-image-loader.js` | `f30783c2977f11626ce70e446d827e02343ef62e9aaf8e983097764d5c9ef2bc` |
| `ai-typing-indicator.js` | `ai-typing-indicator/ai-typing-indicator.js` | `27176146e9ae016c4827d8f6da6b42b7ae1f91ef5a4a5129d9ab38665a62f160` |

**Do not edit these two files.** To update, copy a newer upstream file over them byte for byte, and update the commit, the date
and the hashes above. Only the scripts are copied: no fonts, demo pages, review notes or test pages.

`index.js` is ours: it hands the two UMD scripts to the app as ES exports. The app uses them only through its own wrappers,
`src/ui/AiImageLoader.jsx` and `src/ui/AiTypingIndicator.jsx`.
