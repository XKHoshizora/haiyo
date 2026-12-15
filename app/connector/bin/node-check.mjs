/** The oldest Node this program runs on. */
const OLDEST = 24;

/**
 * What to say when this Node is too old to run the program, or null. Plain JavaScript, and asked before anything else of the program is
 * loaded, so that an old Node reads this sentence instead of failing on something it does not know.
 */
export function nodeTooOld(version = process.versions.node) {
  if (Number(version.split(".")[0]) >= OLDEST) return null;
  return `haiyo-connect 需要 Node.js ${OLDEST} 或更新版本，这台电脑上的是 ${version}。请到 https://nodejs.org 下载安装新版本，再运行这一行。`;
}
