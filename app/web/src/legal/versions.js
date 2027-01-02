// The versions of the terms of service and the privacy policy whose texts are in ./texts/: the service's own two strings
// (app/service/src/legal.ts `LEGAL_VERSIONS`; tests/legal.test.jsx keeps them equal). A text changed in a way people must agree
// to again gets a new version here and there: everyone is then asked again at their next sign-in. A text corrected to say what the
// product already does keeps its version (2026-12-18, 2026-12-23, what is stored encrypted, the download of one's own data, notifications in a
// browser, which go only where the browser itself was told to allow them, and changing the address one signs in with): nobody is stopped to agree to it again.
export const LEGAL_VERSIONS = { terms: "2026-12-16.3", privacy: "2026-12-16.3" };
/** What the versions in force changed, in one line: what the screen that asks again says (auth/screens.jsx `AcceptTerms`). */
export const LEGAL_CHANGES = "可以在应用里删除账号、直接举报人、群和消息了；还写明了录音、画图、手机通知、判断模型和外接 Agent 的内容交给谁，以及别人叫你的 Agent 时用的是你的点数。";
