import { randomUUID } from "node:crypto";
import { isThisMachine } from "../config.ts";
import { askHidden } from "../prompt.ts";

/**
 * The authenticated CLI (docs/design/2026-12-07-admin-foundation.md §2d "The CLI is a named operator"): a routine command signs in over
 * HTTPS (plain http only to this machine; no redirect is followed) to the back office as a named operator — e-mail, password and authenticator code typed in the terminal and never echoed (piped in
 * on stdin when it is not a terminal; never in argv or the environment) — sends the command to the same dispatcher as the admin app, and
 * signs out: the session lasts only that run. No database credential is needed for it. Task A3 switches `invite:create` and
 * `invite:revoke` to it; the rest of the CLI moves in C1.
 */

/** How the CLI names itself to the back office (the security log's browser family `cli`). */
export const CLI_USER_AGENT = "haiyo-cli/1";

/** A refusal the back office answered (its code), or a sign-in that did not succeed. */
export class RemoteRefused extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "RemoteRefused";
  }
}

/** The questions the CLI asks; each answer is one line, never shown. */
export type Ask = (question: string) => Promise<string>;

/** On a terminal: hidden questions. Otherwise: the lines of stdin, one per question (e-mail, password, code). */
export function credentialsAsker(): Ask {
  if (process.stdin.isTTY) return (q) => askHidden(q);
  let lines: Promise<string[]> | null = null;
  let next = 0;
  const all = () =>
    (lines ??= new Promise<string[]>((resolve, reject) => {
      let text = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (c: string) => void (text += c));
      process.stdin.on("end", () => resolve(text.split(/\r?\n/)));
      process.stdin.on("error", reject);
    }));
  return async () => (await all())[next++]?.trim() ?? "";
}

/** `ADMIN_ORIGIN` as an origin, or an error saying it is needed. */
export function adminOriginFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.ADMIN_ORIGIN ?? "";
  if (raw === "") throw new Error("ADMIN_ORIGIN must be set: this command signs in to the back office as a named operator (the CLI keeps no database credential for it)");
  const url = new URL(raw);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("ADMIN_ORIGIN must be an http(s) origin");
  // A password and a code are about to be sent there: https, or this machine alone (development, tests).
  if (url.protocol !== "https:" && !isThisMachine(url.hostname)) throw new Error("ADMIN_ORIGIN must be https (plain http only on this machine): the CLI sends an operator's password and code there");
  return url.origin;
}

interface Answer {
  status: number;
  json: Record<string, unknown> | null;
}

/** One run's session with the back office: its own cookies, nothing kept after the run. */
class AdminSession {
  private jar = new Map<string, string>();
  constructor(private readonly origin: string) {}

  async post(path: string, body: unknown, attempts = 1): Promise<Answer> {
    for (let i = 1; ; i++) {
      try {
        const res = await fetch(`${this.origin}${path}`, {
          method: "POST",
          // Never followed: a 307/308 would hand this body — a password, a code — to wherever it points. A redirect is an answer that is not 200.
          redirect: "manual",
          headers: {
            "content-type": "application/json",
            origin: this.origin,
            "user-agent": CLI_USER_AGENT,
            ...(this.jar.size > 0 ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
          },
          body: JSON.stringify(body ?? {}),
        });
        for (const c of res.headers.getSetCookie()) {
          const [pair, ...attrs] = c.split(";");
          const at = pair!.indexOf("=");
          const name = pair!.slice(0, at).trim();
          const value = pair!.slice(at + 1);
          if (value === "" || attrs.some((a) => /^\s*max-age=0\s*$/i.test(a))) this.jar.delete(name);
          else this.jar.set(name, value);
        }
        const text = await res.text();
        let json: Record<string, unknown> | null = null;
        try {
          json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
        } catch {
          json = null;
        }
        return { status: res.status, json };
      } catch (err) {
        // The answer was lost on the way (network): the same request again — a command's operation id makes that safe (§2g).
        if (i >= attempts) throw err;
        await new Promise((r) => setTimeout(r, 500 * i));
      }
    }
  }

  /** Password, then the authenticator code (a fresh proof, bound to the one command `proof` names, for a dangerous command). */
  async signIn(ask: Ask, proof: { operationId: string; command: string; input: Record<string, unknown>; reasonCategory: string; caseRef?: string }): Promise<void> {
    const email = await ask("Operator e-mail (not shown): ");
    const password = await ask("Password (not shown): ");
    const first = await this.post("/api/admin/auth/sign-in/email", { email, password });
    if (first.status !== 200) throw new RemoteRefused(String(first.json?.error ?? "unauthenticated"), first.status, `sign-in refused (${String(first.json?.error ?? first.status)})`);
    if (first.json?.twoFactorRedirect !== true) {
      await this.signOut();
      throw new RemoteRefused("enrolment_required", 403, "sign-in refused: this operator has no authenticator yet — finish enrolment in the back office first");
    }
    const code = await ask("Authenticator code (not shown): ");
    const second = await this.post("/api/admin/auth/two-factor/verify-totp", { code, proof });
    if (second.status !== 200) throw new RemoteRefused(String(second.json?.error ?? "unauthenticated"), second.status, `sign-in refused (${String(second.json?.error ?? second.status)})`);
  }

  async signOut(): Promise<void> {
    if (![...this.jar.keys()].some((k) => k.endsWith(".session_token"))) return;
    await this.post("/api/admin/auth/sign-out", {}).catch(() => {});
    this.jar.clear();
  }
}

export interface RemoteCommand {
  name: string;
  input: Record<string, unknown>;
  reasonCategory: string;
  caseRef?: string;
}

export interface RemoteReceipt {
  receipt: { operationId: string; command: string; at: string; auditId: string; result: Record<string, unknown> };
  replayed: boolean;
  once?: Record<string, string>;
}

/**
 * Signs in at `origin`, sends one command with a new operation id (retried as the same operation if an answer is lost), signs out. Its
 * receipt, or `RemoteRefused` with the back office's code.
 */
export async function runRemoteCommand(origin: string, ask: Ask, command: RemoteCommand): Promise<RemoteReceipt> {
  const operationId = randomUUID();
  const session = new AdminSession(origin);
  try {
    const body = { operationId, input: command.input, reasonCategory: command.reasonCategory, ...(command.caseRef === undefined ? {} : { caseRef: command.caseRef }) };
    // The proof names this very request: the same operation id, command, input, reason and case (src/admin/operations.ts `proofHash`).
    await session.signIn(ask, { command: command.name, ...body });
    const r = await session.post(`/api/admin/commands/${encodeURIComponent(command.name)}`, body, 3);
    if (r.status !== 200) throw new RemoteRefused(String(r.json?.error ?? "invalid_request"), r.status);
    return r.json as unknown as RemoteReceipt;
  } finally {
    await session.signOut();
  }
}
