// Ours, not vendored: the two components as ES exports (README.md). Each file is a UMD script — `module.exports` where a CommonJS
// `module` is in scope (the build's bundler and the test runner give it one), else a global on `self` (the dev server serves it as a
// plain module). Either way it is read here once, and nothing else imports the files.
import * as loader from "./ai-image-loader.js";
import * as indicator from "./ai-typing-indicator.js";

export const AiImageLoader = loader.default ?? globalThis.AiImageLoader;
export const AiTypingIndicator = indicator.default ?? globalThis.AiTypingIndicator;
