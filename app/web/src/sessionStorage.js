export function sessionStorageForTab() {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}
