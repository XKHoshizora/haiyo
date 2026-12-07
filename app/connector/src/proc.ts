import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";

/**
 * Processes the connector starts: the product of a run in a process tree of its own, killed WHOLE (wiring §3) — on Windows `taskkill /T /F`
 * (the tree by parent), elsewhere the process group the product leads (it is started `detached`: its own group).
 */
export const DETACH = process.platform !== "win32";

/** The system's own tool by absolute path (never one a PATH entry could stand in for). */
export const systemTool = (name: string): string => join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32", name);

export function killTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      const k = spawn(systemTool("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      k.on("error", () => {
        child.kill("SIGKILL");
        resolve();
      });
      k.on("exit", () => resolve());
    });
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
  return Promise.resolve();
}
